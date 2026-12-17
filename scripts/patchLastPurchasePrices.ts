import { ErpSql } from "../interface/erp_sql";
import { HvDb, type HvDbTreeRow, type HvSourceTable, type HvTreeTable } from "../interface/hv_db";
import {
    getCrossProjectCostBatch,
    getItemCostBatch,
    getLastPurchaseBatch,
    getQrCodeCostsBatch,
    type CrossProjectCost,
    type EstimatedItemCost,
    type LastPurchase,
    type QrCodeCost,
    type QrCodeKey,
} from "../interface/erp_bom";
import { rollUpTreeCosts } from "../interface/hvTreeRollup";

const QR_CODE_LIKE_PATTERN = "QRCODE%";
function qrKey(item: QrCodeKey): string {
    return `${item.project}\u0000${item.code}`;
}

const FLAT_TABLES: HvSourceTable[] = ["PDM", "LN"];
const TREE_TABLES: HvTreeTable[] = ["PDM_TREE", "LN_TREE"];

// Same normalization buildHvDb.ts uses (and the same one getLastPurchaseBatch's own leading-zero
// fix relies on) - every code with no recorded price gets looked up under both its as-stored and
// stripped form, since neither alone is safe to assume for every code family.
function stripLeadingZero(code: string): string {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
}

// The other direction - see scripts/buildHvDb.ts's own zeroPadVariant for why this is needed too:
// LN's item codes are 10 digits wide, but a code missing its leading zero(s) never had anything
// to strip, so stripLeadingZero alone can't recover it. Confirmed live: 161/168 of hv.db's
// previously-no-price 9-digit codes resolved to a real purchase once padded to 10 digits, 6 more
// to an estimated cost - a one-character leading-zero typo this common is worth padding for, not
// just stripping.
function zeroPadVariant(code: string): string | null {
    return /^\d+$/.test(code) && code.length < 10 ? code.padStart(10, "0") : null;
}

// interface/erp_bom.ts's getCrossProjectCostBatch is only worth trying for a code specific enough
// that an accidental suffix collision across a 1.4M-row table is implausible - a short or
// non-numeric code (an internal assembly reference like "RAP5915DT1", or QRCODE's own labels,
// already handled by their own tier above) isn't safe to run through it at all.
function isCrossProjectCandidate(code: string): boolean {
    return /^\d+$/.test(code) && code.length >= 9;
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
    const padded = zeroPadVariant(code);
    if (padded) {
        set.add(padded);
    }
}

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
export async function run(): Promise<void> {
    const dryRun = process.argv.includes("--dry-run");

    const erp = new ErpSql();
    try {
        // ---------------------------------------------------------------------------------
        // Phase 0: per-project QR-code label items (interface/erp_bom.ts's getQrCodeCostsBatch) -
        // these are keyed by (project, code) in LN, not by a globally-unique bare code like every
        // other family here, so they need their own lookup and their own project-aware patch
        // (HvDb.patchNullPricesForProjectCode) rather than the generic code-keyed one below. Run
        // first so Phase 1's tree loop (which re-rolls every project it touches regardless of
        // which code(s) in it just got patched) can fold a QR-code leaf's new price in during the
        // same pass instead of needing a second re-roll.
        // ---------------------------------------------------------------------------------
        const readDbQr = new HvDb({ readOnly: true });
        const qrItemsByFlatTable = new Map<HvSourceTable, QrCodeKey[]>();
        const qrItemsByTreeTable = new Map<HvTreeTable, QrCodeKey[]>();
        const allQrItems = new Map<string, QrCodeKey>();
        for (const table of FLAT_TABLES) {
            const items = readDbQr.getNullPriceProjectCodesByPattern(table, QR_CODE_LIKE_PATTERN);
            qrItemsByFlatTable.set(table, items);
            items.forEach((item) => allQrItems.set(qrKey(item), item));
        }
        for (const table of TREE_TABLES) {
            const items = readDbQr.getNullPriceProjectCodesByPatternTree(table, QR_CODE_LIKE_PATTERN);
            qrItemsByTreeTable.set(table, items);
            items.forEach((item) => allQrItems.set(qrKey(item), item));
        }
        readDbQr.close();
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: ${allQrItems.size} unique (project, QR-code label) pair(s) to re-check`,
        );

        const qrResults: Map<string, QrCodeCost> =
            allQrItems.size > 0 ? await getQrCodeCostsBatch(erp, [...allQrItems.values()]) : new Map();
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: resolved ${qrResults.size} of them (real purchase or standing cost)`,
        );

        if (dryRun) {
            for (const table of FLAT_TABLES) {
                const items = qrItemsByFlatTable.get(table) ?? [];
                const resolvable = items.filter((item) => qrResults.has(qrKey(item))).length;
                console.log(
                    `[${elapsed()}] patchLastPurchasePrices: QR-code - ${table} - ${resolvable}/${items.length} pair(s) would get a price`,
                );
            }
        } else if (allQrItems.size > 0) {
            const hvDbQr = new HvDb();
            try {
                for (const table of FLAT_TABLES) {
                    const updates = new Map<
                        string,
                        { unitPrice: number; currency: string | null; date: string | null; isEstimate: boolean }
                    >();
                    for (const item of qrItemsByFlatTable.get(table) ?? []) {
                        const key = qrKey(item);
                        const result = qrResults.get(key);
                        if (result) {
                            updates.set(key, result);
                        }
                    }
                    const changed = hvDbQr.patchNullPricesForProjectCode(table, updates);
                    console.log(`[${elapsed()}] patchLastPurchasePrices: QR-code - patched ${changed} row(s) in ${table}`);
                }
            } finally {
                hvDbQr.close();
            }
        }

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

        // ---------------------------------------------------------------------------------
        // Phase 1.5: cross-project fallback (interface/erp_bom.ts's getCrossProjectCostBatch) -
        // for whatever's still unpriced even under this exact code's own (blank- or project-
        // prefixed) item record, borrow the most recently-dated purchase/standing cost from ANY
        // other project that's purchased/costed the identical suffix. Computed from the ORIGINAL
        // (pre-variant-expansion) per-table code lists, not allNullPriceCodes, since a code is
        // only a real candidate once every narrower exact-match tier above has already failed for
        // it, and allNullPriceCodes mixes in zero-pad/strip variants that aren't the real code
        // itself. Run before Phase 2 so a borrowed REAL purchase here outranks Phase 2's generic
        // same-bare-code standing-cost estimate.
        // ---------------------------------------------------------------------------------
        const crossProjectCandidates = new Set<string>();
        for (const codes of [...nullPriceCodesByFlatTable.values(), ...nullPriceCodesByTreeTable.values()]) {
            for (const code of codes) {
                if (!lastPurchaseByCode.has(stripLeadingZero(code)) && isCrossProjectCandidate(code)) {
                    crossProjectCandidates.add(code);
                }
            }
        }
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: ${crossProjectCandidates.size} code(s) specific enough to try the ` +
                `cross-project fallback`,
        );
        const crossProjectByCode: Map<string, CrossProjectCost> =
            crossProjectCandidates.size > 0 ? await getCrossProjectCostBatch(erp, [...crossProjectCandidates]) : new Map();
        console.log(
            `[${elapsed()}] patchLastPurchasePrices: resolved ${crossProjectByCode.size} of them from another project's ` +
                `purchase/cost record`,
        );

        if (dryRun) {
            for (const table of FLAT_TABLES) {
                // Distinct codes, not rows - a code can appear in many projects, so the real row
                // count patchNullPrices reports later is typically several times higher than this.
                const resolvable = (nullPriceCodesByFlatTable.get(table) ?? []).filter((code) =>
                    lastPurchaseByCode.has(stripLeadingZero(code)),
                ).length;
                const crossProjectResolvable = (nullPriceCodesByFlatTable.get(table) ?? []).filter((code) =>
                    crossProjectByCode.has(code),
                ).length;
                console.log(
                    `[${elapsed()}] patchLastPurchasePrices: ${table} - ${resolvable} distinct code(s) would get a real ` +
                        `price, ${crossProjectResolvable} more via the cross-project fallback`,
                );
            }
            const stillUnpriced = new Set<string>();
            for (const code of allNullPriceCodes) {
                if (!lastPurchaseByCode.has(stripLeadingZero(code)) && !crossProjectByCode.has(code)) {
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
                    const estimateUpdates = new Map<
                        string,
                        { estimatedUnitPrice: number; estimatedCurrency: string | null; estimatedCostDate: string | null }
                    >();
                    for (const code of nullPriceCodesByFlatTable.get(table) ?? []) {
                        const purchase = lastPurchaseByCode.get(stripLeadingZero(code));
                        if (purchase) {
                            updates.set(code, {
                                unitPrice: purchase.unitPrice,
                                currency: purchase.currency,
                                lastPurchaseDate: purchase.orderDate,
                            });
                            continue;
                        }
                        const crossProject = crossProjectByCode.get(code);
                        if (!crossProject) {
                            continue;
                        }
                        if (crossProject.isEstimate) {
                            estimateUpdates.set(code, {
                                estimatedUnitPrice: crossProject.unitPrice,
                                estimatedCurrency: crossProject.currency,
                                estimatedCostDate: crossProject.date,
                            });
                        } else {
                            // date is only ever null for the isEstimate branch (lastCostCalc can
                            // be unset) - a real purchase always has an order date.
                            updates.set(code, {
                                unitPrice: crossProject.unitPrice,
                                currency: crossProject.currency,
                                lastPurchaseDate: crossProject.date!,
                            });
                        }
                    }
                    const changed = hvDb.patchNullPrices(table, updates);
                    console.log(`[${elapsed()}] patchLastPurchasePrices: patched ${changed} row(s) in ${table}`);
                    if (estimateUpdates.size > 0) {
                        const estimateChanged = hvDb.patchNullEstimates(table, estimateUpdates);
                        console.log(
                            `[${elapsed()}] patchLastPurchasePrices: patched ${estimateChanged} more row(s) in ${table} via ` +
                                `the cross-project fallback's own standing-cost estimate`,
                        );
                    }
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
                            // QR-code label items are keyed by (project, code) in LN, not by a
                            // globally-unique bare code - see getQrCodeCostsBatch's own comment.
                            if (row.code.startsWith("QRCODE")) {
                                const qr = qrResults.get(qrKey({ project, code: row.code }));
                                if (!qr) {
                                    return row;
                                }
                                patchedNodes++;
                                return qr.isEstimate
                                    ? { ...row, estimatedUnitPrice: qr.unitPrice, estimatedCurrency: qr.currency, estimatedCostDate: qr.date }
                                    : {
                                          ...row,
                                          unitPrice: qr.unitPrice,
                                          currency: qr.currency,
                                          lastPurchaseDate: qr.date,
                                          isComputedCost: false,
                                          isPartialCost: false,
                                      };
                            }

                            const purchase = lastPurchaseByCode.get(stripLeadingZero(row.code));
                            if (purchase) {
                                patchedNodes++;
                                return {
                                    ...row,
                                    unitPrice: purchase.unitPrice,
                                    currency: purchase.currency,
                                    lastPurchaseDate: purchase.orderDate,
                                    isComputedCost: false,
                                    isPartialCost: false,
                                };
                            }

                            const crossProject = crossProjectByCode.get(row.code);
                            if (!crossProject) {
                                return row;
                            }
                            patchedNodes++;
                            return crossProject.isEstimate
                                ? {
                                      ...row,
                                      estimatedUnitPrice: crossProject.unitPrice,
                                      estimatedCurrency: crossProject.currency,
                                      estimatedCostDate: crossProject.date,
                                  }
                                : {
                                      ...row,
                                      unitPrice: crossProject.unitPrice,
                                      currency: crossProject.currency,
                                      lastPurchaseDate: crossProject.date,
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
