/**
 * Re-applies interface/hvTreeRollup.ts's now-estimate-aware rollUpTreeCosts to PDM_TREE/LN_TREE
 * data already sitting in hv.db - a pure local read-recompute-rewrite pass, no PDM/ERP network
 * calls at all. This is safe to do purely locally because everything the corrected rollup needs
 * (every leaf's estimated_unit_price/estimated_currency/estimated_cost_date, the LN standing-cost
 * fallback scripts/buildHvDb.ts already looked up and wrote to every leaf that needed one) is
 * already stored in hv.db from the original build - the bug was never missing data, just that
 * rollUpTreeCosts ran before that fallback could be folded into a parent's sum.
 *
 * For each project: resets every node where isComputedCost was true back to an unrolled state
 * (unitPrice/currency/lastPurchaseDate = null, isComputedCost/isPartialCost = false) - otherwise
 * rollUpTreeCosts would skip it outright (it only ever recomputes a node it finds with
 * unitPrice === null) and the stale, real-purchases-only rollup value would survive untouched.
 * Leaves are never reset; they already carry whatever real/estimated price they're going to have.
 * Re-runs rollUpTreeCosts, then re-derives present_value_nic/ppi for every node whose price just
 * changed via interface/presentValue.ts's computePresentValues - called with an empty rate table
 * instead of a live fetchEurRates() call, since EUR and the fixed-rate legacy currencies (ITL)
 * resolve identically with or without one; a rolled-up node that ends up in some other foreign
 * currency will get a null present value here, the same "can't convert" fallback the live build
 * path already uses for a currency it has no rate for - a from-scratch scripts/buildHvDb.ts
 * rebuild (or scripts/patchPresentValues.ts afterward) is the way to resolve those for real.
 *
 * `--project HV09000[,HV09001,...]` scopes this to just those projects instead of every one in
 * hv.db; `--dry-run` logs what would change (per-table node counts, the aggregate level-0 total
 * before/after) without writing anything.
 */
export declare function run(): Promise<void>;
//# sourceMappingURL=reapplyTreeRollup.d.ts.map