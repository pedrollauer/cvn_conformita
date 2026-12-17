import { ErpSql } from "../interface/erp_sql";
import { HvDb, type HvDbTreeRow, type HvSourceTable, type HvTreeTable } from "../interface/hv_db";
import { getItemCostBatch, getLastPurchaseBatch, type EstimatedItemCost, type LastPurchase } from "../interface/erp_bom";
import { rollUpTreeCosts } from "../interface/hvTreeRollup";

const FLAT_TABLES: HvSourceTable[] = ["PDM", "LN"];
const TREE_TABLES: HvTreeTable[] = ["PDM_TREE", "LN_TREE"];

// Same normalization buildHvDb.ts uses (and the same one getLastPurchaseBatch's own leading-zero
// fix relies on) - every code with no recorded price gets looked up under both its as-stored and
// stripped form, since neither alone is safe to assume for every code family.
function stripLeadingZero(code: string): string {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
}

const startedAt = Date.now();
function elapsed(): string {
    const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

function addCode(set: Set<string>, code: string): void {
    set.add(code);
    set.add(stripLeadingZero(code));
}

/**
 * Re-runs two price lookups against whatever in hv.db currently has none, without re-fetching
 * anything from PDM or re-running any LN BOM-tree query - it only re-reads hv.db's own
 * already-stored (project, code, level, quantity...) structure, so a full pass over every project
 * finishes in minutes rather than the hours a real scripts/buildHvDb.ts rebuild takes.
 *
 * Phase 1 - real LN purchase prices (getLastPurchaseBatch), same as before: patches flat tables
 * directly (HvDb.patchNullPrices); tree tables need more than a blind UPDATE, since patching a
 * leaf's price can make an ancestor assembly newly roll-up-able, so every project with at least
 * one unpriced tree node gets its whole tree re-read, re-rolled-up (rollUpTreeCosts), and written
 * back via HvDb.replaceProjectsTree.
 *
 * Phase 2 - LN's standard/estimated cost (tticpr007100, via getItemCostBatch) as a last resort for
 * whatever phase 1 still left unpriced, e.g. cheap standard hardware that's never been through an
 * individual purchase order. Deliberately never fed into rollUpTreeCosts (see hvTreeRollup.ts's
 * TreeCostNode - estimated cost lives in its own column, isComputedCost/isPartialCost only ever
 * reflect real/rolled-up prices) - a generic standing cost for one component shouldn't quietly
 * inflate a parent assembly's computed total, so this is a plain code-keyed UPDATE
 * (HvDb.patchNullEstimates) across all four tables, no per-project rollup re-run needed at all.
 */
export async function run(): Promise<void> {
    const dryRun = process.argv.includes("--dry-run");

    const erp = new ErpSql();
    try {
        // ---------------------------------------------------------------------------------
        // Phase 1: real LN purchase prices
        // ---------------------------------------------------------------------------------
        const readDb = new HvDb({ readOnly: true });
        const nullPriceCodesByFlatTable = new Map<HvSourceTable, string[]>();
        const nullPriceCodesByTreeTable = new Map<HvTreeTable, string[]>();
        const allNullPriceCodes = new Set<string>();

        for (const table of FLAT_TABLES) {
            const codes = readDb.getNullPriceCodes(table);
            nullPriceCodesByFlatTable.set(table, codes);
            codes.forEach((code) => addCode(allNullPriceCodes, code));
        }
        for (const table of TREE_TABLES) {
            const codes = readDb.getNullPriceCodesTree(table);
            nullPriceCodesByTreeTable.set(table, codes);
            codes.forEach((code) => addCode(allNullPriceCodes, code));
        }
        readDb.close();
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: ${allNullPriceCodes.size} unique no-price code variant(s) to re-check`,
        );

        const lastPurchaseByCode: Map<string, LastPurchase> =
            allNullPriceCodes.size > 0 ? await getLastPurchaseBatch(erp, [...allNullPriceCodes]) : new Map();
        console.log(`[${elapsed()}] patchLastPurchasePrices: found a real purchase price for ${lastPurchaseByCode.size} of them`);

        if (dryRun) {
            for (const table of FLAT_TABLES) {
                // Distinct codes, not rows - a code can appear in many projects, so the real row
                // count patchNullPrices reports later is typically several times higher than this.
                const resolvable = (nullPriceCodesByFlatTable.get(table) ?? []).filter((code) =>
                    lastPurchaseByCode.has(stripLeadingZero(code)),
                ).length;
                console.log(
                    `[${elapsed()}] patchLastPurchasePrices: ${table} - ${resolvable} distinct code(s) would get a real price`,
                );
            }
            const stillUnpriced = new Set<string>();
            for (const code of allNullPriceCodes) {
                if (!lastPurchaseByCode.has(stripLeadingZero(code))) {
                    stillUnpriced.add(code);
                }
            }
            const estimatedPreview = stillUnpriced.size > 0 ? await getItemCostBatch(erp, [...stillUnpriced]) : new Map();
            console.log(
                `[${elapsed()}] patchLastPurchasePrices: of the rest, ${estimatedPreview.size} code(s) have an LN ` +
                    `standard/estimated cost available as a fallback`,
            );
            console.log(`[${elapsed()}] patchLastPurchasePrices: --dry-run, not writing to hv.db`);
            return;
        }

        {
            const hvDb = new HvDb();
            try {
                for (const table of FLAT_TABLES) {
                    const updates = new Map<string, { unitPrice: number; currency: string | null; lastPurchaseDate: string }>();
                    for (const code of nullPriceCodesByFlatTable.get(table) ?? []) {
                        const purchase = lastPurchaseByCode.get(stripLeadingZero(code));
                        if (purchase) {
                            updates.set(code, {
                                unitPrice: purchase.unitPrice,
                                currency: purchase.currency,
                                lastPurchaseDate: purchase.orderDate,
                            });
                        }
                    }
                    const changed = hvDb.patchNullPrices(table, updates);
                    console.log(`[${elapsed()}] patchLastPurchasePrices: patched ${changed} row(s) in ${table}`);
                }

                for (const table of TREE_TABLES) {
                    const projects = hvDb.getProjectsWithNullPriceTree(table);
                    console.log(`[${elapsed()}] patchLastPurchasePrices: ${table} - re-checking ${projects.length} project(s)`);

                    let patchedNodes = 0;
                    let rolledUpBefore = 0;
                    let rolledUpAfter = 0;
                    let processed = 0;
                    for (const project of projects) {
                        const rows = hvDb.getTreeRowsForProject(table, project);
                        rolledUpBefore += rows.filter((row) => row.isComputedCost).length;

                        const working: HvDbTreeRow[] = rows.map((row) => {
                            if (row.unitPrice !== null) {
                                // Already priced (directly, or already rolled up from a prior
                                // build) - reset nothing; rollUpTreeCosts below only recomputes
                                // nodes it finds with unitPrice === null, so a stale rollup
                                // naturally gets revisited only if something upstream changes.
                                return row;
                            }
                            const purchase = lastPurchaseByCode.get(stripLeadingZero(row.code));
                            if (!purchase) {
                                return row;
                            }
                            patchedNodes++;
                            return {
                                ...row,
                                unitPrice: purchase.unitPrice,
                                currency: purchase.currency,
                                lastPurchaseDate: purchase.orderDate,
                                isComputedCost: false,
                                isPartialCost: false,
                            };
                        });

                        rollUpTreeCosts(working);
                        rolledUpAfter += working.filter((row) => row.isComputedCost).length;
                        hvDb.replaceProjectsTree(table, [project], working);

                        processed++;
                        if (processed % 10 === 0 || processed === projects.length) {
                            console.log(
                                `[${elapsed()}] patchLastPurchasePrices: ${table} - ${processed}/${projects.length} ` +
                                    `project(s) done (last: ${project})`,
                            );
                        }
                    }
                    console.log(
                        `[${elapsed()}] patchLastPurchasePrices: ${table} - ${patchedNodes} node(s) got a direct price, ` +
                            `rolled-up node count ${rolledUpBefore} -> ${rolledUpAfter}`,
                    );
                }
            } finally {
                hvDb.close();
            }
        }

        // ---------------------------------------------------------------------------------
        // Phase 2: LN's standard/estimated cost, for whatever phase 1 still left unpriced
        // ---------------------------------------------------------------------------------
        const readDb2 = new HvDb({ readOnly: true });
        const nullCostCodesByTable = new Map<HvSourceTable | HvTreeTable, string[]>();
        const allNullCostCodes = new Set<string>();
        for (const table of FLAT_TABLES) {
            const codes = readDb2.getNullCostCodes(table);
            nullCostCodesByTable.set(table, codes);
            codes.forEach((code) => addCode(allNullCostCodes, code));
        }
        for (const table of TREE_TABLES) {
            const codes = readDb2.getNullCostCodesTree(table);
            nullCostCodesByTable.set(table, codes);
            codes.forEach((code) => addCode(allNullCostCodes, code));
        }
        readDb2.close();
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: ${allNullCostCodes.size} unique still-no-cost code variant(s) - ` +
                `checking LN's standard cost...`,
        );

        const estimatedCostByCode: Map<string, EstimatedItemCost> =
            allNullCostCodes.size > 0 ? await getItemCostBatch(erp, [...allNullCostCodes]) : new Map();
        console.log(`[${elapsed()}] patchLastPurchasePrices: found a standard/estimated cost for ${estimatedCostByCode.size} of them`);

        const hvDb2 = new HvDb();
        try {
            for (const table of [...FLAT_TABLES, ...TREE_TABLES]) {
                const updates = new Map<
                    string,
                    { estimatedUnitPrice: number; estimatedCurrency: string | null; estimatedCostDate: string | null }
                >();
                for (const code of nullCostCodesByTable.get(table) ?? []) {
                    const estimate = estimatedCostByCode.get(stripLeadingZero(code));
                    if (estimate) {
                        updates.set(code, {
                            estimatedUnitPrice: estimate.unitPrice,
                            estimatedCurrency: estimate.currency,
                            estimatedCostDate: estimate.date,
                        });
                    }
                }
                const changed = hvDb2.patchNullEstimates(table, updates);
                console.log(`[${elapsed()}] patchLastPurchasePrices: patched ${changed} row(s) with an estimated cost in ${table}`);
            }
        } finally {
            hvDb2.close();
        }
    } finally {
        await erp.close();
    }
}

if (require.main === module) {
    run().catch((err) => {
        console.error("patchLastPurchasePrices failed:", err);
        process.exitCode = 1;
    });
}
