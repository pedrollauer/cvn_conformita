import { HvDb, type HvDbTreeRow, type HvTreeTable } from "../interface/hv_db";
import { rollUpTreeCosts } from "../interface/hvTreeRollup";
import { computePresentValues } from "../interface/presentValue";

const TREE_TABLES: HvTreeTable[] = ["PDM_TREE", "LN_TREE"];

const startedAt = Date.now();
function elapsed(): string {
    const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

function targetProjects(): string[] | null {
    const idx = process.argv.indexOf("--project");
    if (idx === -1) {
        return null;
    }
    const raw = process.argv[idx + 1];
    if (!raw) {
        throw new Error("--project requires a comma-separated list of project codes (e.g. --project HV09000)");
    }
    return raw.split(",").map((code) => code.trim().toUpperCase()).filter((code) => code.length > 0);
}

function rootTotal(rows: HvDbTreeRow[]): number {
    return rows.filter((row) => row.level === 0).reduce((sum, row) => sum + (row.unitPrice ?? 0) * row.totalQuantity, 0);
}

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
export async function run(): Promise<void> {
    const dryRun = process.argv.includes("--dry-run");
    const only = targetProjects();

    // One project's rows at a time (getTreeRowsForProject), never the whole table (getAllTreeRows)
    // - PDM_TREE/LN_TREE across the full ~550-project run are 1-3M+ rows each, and holding every
    // project's rows in memory simultaneously (plus their reset/recomputed copies) exhausted
    // Node's default heap. The project *list* alone (getDistinctProjectsTree) is cheap - it's only
    // each project's full row set that needs to stay scoped to one loop iteration.
    const readDb = new HvDb({ readOnly: true });
    const projectsByTable = new Map<HvTreeTable, string[]>();
    for (const table of TREE_TABLES) {
        projectsByTable.set(table, only ?? readDb.getDistinctProjectsTree(table));
    }
    readDb.close();
    console.log(
        `[${elapsed()}] reapplyTreeRollup: ${[...projectsByTable.values()].reduce((s, p) => s + p.length, 0)} ` +
            `(table, project) group(s) to re-roll` + (only ? ` (scoped to ${only.join(", ")})` : ""),
    );

    let grandRootBefore = 0;
    let grandRootAfter = 0;
    let grandPartialBefore = 0;
    let grandPartialAfter = 0;

    // A fresh read connection per project (rather than one held open the whole run) so a project's
    // rows are only ever read, transformed, and written once each, with nothing retained afterward.
    const hvDb = dryRun ? new HvDb({ readOnly: true }) : new HvDb();
    try {
        for (const table of TREE_TABLES) {
            const projects = projectsByTable.get(table)!;
            let processed = 0;
            let changedNodeCount = 0;

            for (const project of projects) {
                const rows = hvDb.getTreeRowsForProject(table, project);
                if (rows.length === 0) {
                    continue;
                }
                grandRootBefore += rootTotal(rows);
                grandPartialBefore += rows.filter((row) => row.isPartialCost).length;

                const working: HvDbTreeRow[] = rows.map((row) =>
                    row.isComputedCost
                        ? { ...row, unitPrice: null, currency: null, lastPurchaseDate: null, isComputedCost: false, isPartialCost: false }
                        : row,
                );

                rollUpTreeCosts(working);

                for (let i = 0; i < working.length; i++) {
                    const row = working[i]!;
                    if (!row.isComputedCost) {
                        continue;
                    }
                    const pv = computePresentValues({ price: row.unitPrice, currency: row.currency, date: row.lastPurchaseDate }, {});
                    row.presentValueNic = pv.presentValueNic;
                    row.presentValuePpi = pv.presentValuePpi;
                    if (row.unitPrice !== rows[i]!.unitPrice) {
                        changedNodeCount++;
                    }
                }

                grandRootAfter += rootTotal(working);
                grandPartialAfter += working.filter((row) => row.isPartialCost).length;

                if (!dryRun) {
                    hvDb.replaceProjectsTree(table, [project], working);
                }

                processed++;
                if (processed % 50 === 0 || processed === projects.length) {
                    console.log(`[${elapsed()}] reapplyTreeRollup: ${table} - ${processed}/${projects.length} project(s) processed`);
                }
            }
            console.log(
                `[${elapsed()}] reapplyTreeRollup: ${table} - ${changedNodeCount} node price(s) changed across ${projects.length} project(s)`,
            );
        }
    } finally {
        hvDb.close();
    }

    console.log(
        `[${elapsed()}] reapplyTreeRollup: level-0 (root) total across all re-rolled projects, both tables: ` +
            `${grandRootBefore.toFixed(2)} -> ${grandRootAfter.toFixed(2)} ` +
            `(raw unit_price * total_quantity, no inflation correction or filter_out_distinta.txt applied)`,
    );
    console.log(
        `[${elapsed()}] reapplyTreeRollup: isPartialCost node count: ${grandPartialBefore} -> ${grandPartialAfter} ` +
            `(now only set when a component has no price information at all, real or estimated)`,
    );
    if (dryRun) {
        console.log(`[${elapsed()}] reapplyTreeRollup: --dry-run, hv.db not written`);
    }
}

if (require.main === module) {
    run().catch((err) => {
        console.error("reapplyTreeRollup failed:", err);
        process.exitCode = 1;
    });
}
