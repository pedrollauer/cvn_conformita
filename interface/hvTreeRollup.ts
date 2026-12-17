import { convertToEur } from "./presentValue";

// The minimal shape rollUpTreeCosts needs - both scripts/buildHvDb.ts's TreeWorkingRow and
// scripts/patchLastPurchasePrices.ts's HvDbTreeRow satisfy this structurally, so either can be
// passed in directly without conversion.
export interface TreeCostNode {
    level: number;
    ownQuantity: number;
    unitPrice: number | null;
    currency: string | null;
    lastPurchaseDate: string | null;
    isComputedCost: boolean;
    isPartialCost: boolean;
    // LN's generic standing/estimated cost (tticpr007100) - the same last-resort fallback a leaf
    // shows on its own row when it's never been through an individual purchase order. Used here
    // (since this rule changed) as a fallback input to a parent's rollup sum too, not just for a
    // node's own display: see effectivePrice below for why "no real price" no longer means "no
    // usable price at all" for rollup purposes.
    estimatedUnitPrice: number | null;
    estimatedCurrency: string | null;
    estimatedCostDate: string | null;
}

// A node's own best-available price for rollup purposes - its real purchase price if it has one,
// LN's standing-cost estimate otherwise. Mirrors the "hasPrice" check frontend/src/pages/
// HvRangeView.tsx's summarize() already uses for the flat view's own total
// (lastPurchaseUnitPrice ?? estimatedUnitPrice) - this is what makes a parent's rolled-up total
// agree with the flat/leaf-level total instead of silently dropping every branch that bottoms
// out in an estimate-only leaf.
function effectivePrice(node: Pick<TreeCostNode, "unitPrice" | "estimatedUnitPrice">): number | null {
    return node.unitPrice ?? node.estimatedUnitPrice;
}
function effectiveCurrency(node: Pick<TreeCostNode, "unitPrice" | "currency" | "estimatedCurrency">): string | null {
    return node.unitPrice !== null ? node.currency : node.estimatedCurrency;
}
function effectiveDate(node: Pick<TreeCostNode, "unitPrice" | "lastPurchaseDate" | "estimatedCostDate">): string | null {
    return node.unitPrice !== null ? node.lastPurchaseDate : node.estimatedCostDate;
}

/**
 * Fills in a unit price (and currency/date) for every node that has children but no direct
 * purchase price of its own - an assembly is almost never bought as a single line item, only its
 * leaf components are, so without this every non-leaf row in the tree would show no cost at all.
 * Walks `nodes` back to front: in a pre-order tree listing, every node's descendants sit at
 * larger indexes than the node itself, so by the time a node is reached here all of its children
 * (and, transitively, grandchildren) have already been resolved by this same pass. A node that
 * already has a direct price keeps it untouched - some sub-assemblies really are also bought as
 * a complete unit sometimes - only a childless-of-price, children-ful node gets a rolled-up one.
 *
 * Sums whatever direct children DO have a usable price (real purchase first, LN's standing-cost
 * estimate otherwise - see effectivePrice), converting each one to EUR first (interface/
 * presentValue.ts's convertToEur - a 1:1 no-op for EUR, a fixed legacy rate for currencies like
 * ITL, a live ECB rate for anything else `eurRates` has one for) rather than requiring every
 * sibling to already share one currency string. Confirmed live: plenty of nodes have siblings
 * priced in both EUR and ITL (old components never repriced since the changeover), and summing
 * raw native-currency numbers has no sound way to combine those - converting first instead of
 * comparing currency strings is what actually lets both sides of that split count, rather than
 * one arbitrarily "winning" as the sum's currency and the other being discarded every time it
 * differs. Only a child whose price is in neither EUR nor a currency `eurRates` covers (or that
 * has no price at all, real or estimated) gets skipped - the same "can't produce a number" case
 * frontend/src/pages/HvRangeView.tsx's own present-value columns already show as blank.
 *
 * Skips only a child that's truly unresolvable (no price at all, or an unconvertible currency)
 * rather than refusing to roll up at all - a node with 21 children where 17 resolve still gets a
 * real (if partial) cost instead of staying blank forever just because a handful of its siblings
 * can't be priced. `isPartialCost` is set whenever at least one direct child was excluded this
 * way, so a caller can still tell "real total" apart from "lower bound, some components missing
 * entirely" - this was a plain boolean guard (sum only if *every* child resolved) until it turned
 * out to cascade: a project's own top-level code inherits its single child's nullness, which
 * inherits its own children's, so one unresolvable leaf anywhere on the leftmost spine of a tree
 * was enough to leave the whole project's root blank.
 *
 * Folding in the estimated-cost fallback and converting-rather-than-matching currencies (rather
 * than leaving the estimate leaf-only and requiring an exact currency match, as the original
 * version of this function did) were both deliberate reversals, not oversights being restored -
 * the original design intentionally kept a generic non-purchase estimate out of any computed
 * parent total, and intentionally left currency conversion for later (once, at the very end, per
 * node) rather than during the sum itself. In practice both meant the same failure mode: a
 * project whose own top-level rollup touched even one estimate-only or off-currency leaf (common -
 * cheap standard hardware is rarely bought on its own PO line, and old components can still carry
 * a pre-euro ITL price) lost that leaf's value entirely at every ancestor above it, while the
 * flat/leaf-level view - which prices and EUR-converts each leaf independently before ever summing
 * anything - counted it fine. The two views ended up answering the same "what's this project
 * worth" question with numbers that could differ by tens of thousands of EUR depending only on
 * where in the tree you summed from.
 *
 * Shared by scripts/buildHvDb.ts (first build), scripts/patchLastPurchasePrices.ts (re-running
 * rollup after patching a project's leaf prices in place), and scripts/reapplyTreeRollup.ts
 * (re-running it across already-built data after this rule itself changed) so all three apply
 * the exact same logic rather than copies drifting apart. `eurRates` defaults to `{}` - that's
 * enough to resolve every EUR/ITL child (the only currencies seen in this data so far) with no
 * network call at all; a caller with a live rate table (e.g. a fresh scripts/buildHvDb.ts run)
 * can pass one to also resolve any other currency instead of leaving it partial.
 */
export function rollUpTreeCosts<T extends TreeCostNode>(nodes: T[], eurRates: Record<string, number> = {}): void {
    for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i]!;
        if (node.unitPrice !== null) {
            continue;
        }

        const children: T[] = [];
        let j = i + 1;
        while (j < nodes.length && nodes[j]!.level > node.level) {
            if (nodes[j]!.level === node.level + 1) {
                children.push(nodes[j]!);
            }
            j++;
        }
        if (children.length === 0) {
            continue;
        }

        let totalEur = 0;
        let latestDate: string | null = null;
        let pricedCount = 0;
        let partial = false;
        for (const child of children) {
            const childPrice = effectivePrice(child);
            const childCurrency = effectiveCurrency(child);
            // A null currency alongside a real price has never been observed in this data, but
            // if it ever happens, treat it as already-EUR rather than discarding a price we do
            // have - the permissive behaviour the old same-string check also had for this case.
            const eurPrice =
                childPrice === null ? null : childCurrency === null ? childPrice : convertToEur(childPrice, childCurrency, eurRates);
            if (eurPrice === null) {
                partial = true;
                continue;
            }
            totalEur += eurPrice * child.ownQuantity;
            pricedCount++;
            const childDate = effectiveDate(child);
            if (childDate && (!latestDate || childDate > latestDate)) {
                latestDate = childDate;
            }
        }

        if (pricedCount > 0) {
            node.unitPrice = totalEur;
            node.currency = "EUR";
            node.lastPurchaseDate = latestDate;
            node.isComputedCost = true;
            node.isPartialCost = partial;
        }
    }
}
