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
 * Sums whatever direct children DO have a price, skipping ones that don't (or that disagree on
 * currency with the rest) rather than refusing to roll up at all - a node with 21 children where
 * 17 are priced still gets a real (if partial) cost instead of staying blank forever just because
 * a handful of its siblings have never been purchased. `isPartialCost` is set whenever at least
 * one direct child was excluded this way, so a caller can still tell "real total" apart from
 * "lower bound, some components missing" - this was a plain boolean guard (sum only if *every*
 * child resolved) until it turned out to cascade: a project's own top-level code inherits its
 * single child's nullness, which inherits its own children's, so one unpriced leaf anywhere on
 * the leftmost spine of a tree was enough to leave the whole project's root blank.
 *
 * Shared by scripts/buildHvDb.ts (first build), scripts/patchLastPurchasePrices.ts (re-running
 * rollup after patching a project's leaf prices in place), and scripts/reapplyTreeRollup.ts
 * (re-running it across already-built data after this rule itself changed) so all three apply
 * the exact same logic rather than copies drifting apart.
 */
export function rollUpTreeCosts<T extends TreeCostNode>(nodes: T[]): void {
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

        let total = 0;
        let currency: string | null = null;
        let latestDate: string | null = null;
        let pricedCount = 0;
        let partial = false;
        for (const child of children) {
            if (child.unitPrice === null) {
                partial = true;
                continue;
            }
            if (child.currency !== null) {
                if (currency === null) {
                    currency = child.currency;
                } else if (currency !== child.currency) {
                    // Mixed currencies among siblings - don't guess a conversion, just leave this
                    // one out of the sum (same treatment as an unpriced child).
                    partial = true;
                    continue;
                }
            }
            total += child.unitPrice * child.ownQuantity;
            pricedCount++;
            if (child.lastPurchaseDate && (!latestDate || child.lastPurchaseDate > latestDate)) {
                latestDate = child.lastPurchaseDate;
            }
        }

        if (pricedCount > 0) {
            node.unitPrice = total;
            node.currency = currency;
            node.lastPurchaseDate = latestDate;
            node.isComputedCost = true;
            node.isPartialCost = partial;
        }
    }
}
