/**
 * Re-runs several price lookups against whatever in hv.db currently has none, without re-fetching
 * anything from PDM or re-running any LN BOM-tree query - it only re-reads hv.db's own
 * already-stored (project, code, level, quantity...) structure, so a full pass over every project
 * finishes in minutes rather than the hours a real scripts/buildHvDb.ts rebuild takes.
 *
 * Phase 0 - per-project QR-code label items (own section below).
 *
 * Phase 1 - real LN purchase prices (getLastPurchaseBatch), same as before: patches flat tables
 * directly (HvDb.patchNullPrices); tree tables need more than a blind UPDATE, since patching a
 * leaf's price can make an ancestor assembly newly roll-up-able, so every project with at least
 * one unpriced tree node gets its whole tree re-read, re-rolled-up (rollUpTreeCosts), and written
 * back via HvDb.replaceProjectsTree.
 *
 * Phase 1.5 - the cross-project fallback (own section below), folded into the very same flat
 * updates/tree re-roll Phase 1 already does rather than its own separate pass.
 *
 * Phase 2 - LN's standard/estimated cost (tticpr007100, via getItemCostBatch) as a last resort for
 * whatever phase 1 still left unpriced, e.g. cheap standard hardware that's never been through an
 * individual purchase order. Deliberately never fed into rollUpTreeCosts (see hvTreeRollup.ts's
 * TreeCostNode - estimated cost lives in its own column, isComputedCost/isPartialCost only ever
 * reflect real/rolled-up prices) - a generic standing cost for one component shouldn't quietly
 * inflate a parent assembly's computed total, so this is a plain code-keyed UPDATE
 * (HvDb.patchNullEstimates) across all four tables, no per-project rollup re-run needed at all.
 */
export declare function run(): Promise<void>;
//# sourceMappingURL=patchLastPurchasePrices.d.ts.map