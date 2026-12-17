import { ErpSql } from "../interface/erp_sql";
import { PdmSql } from "../interface/pdm_sql";
import { HvDb, type HvDbRow, type HvDbTreeRow } from "../interface/hv_db";
import {
    getItemCostBatch,
    getLastPurchaseBatch,
    getLnBomTree,
    getProjectTopItems,
    getQrCodeCostsBatch,
    listKnownProjectCodes,
    type QrCodeCost,
    type QrCodeKey,
} from "../interface/erp_bom";
import { getPdmBomDetailed, getPdmBomTree } from "../interface/pdmBomCli";
import { rollUpTreeCosts } from "../interface/hvTreeRollup";
import { computePresentValues, fetchEurRates } from "../interface/presentValue";

// "ERP strips a leading zero PDM keeps" is the common case, not a universal rule - some code
// families (e.g. "01*") turned out to keep their leading zero on the ERP side too, which used to
// make every lookup for them silently miss (confirmed live: getLastPurchase resolved a real
// purchase for "0101000034" but not for the stripped "101000034"). Rather than hardcoding which
// families are exceptions, both forms of every code get looked up (see addCode below) and
// interface/erp_bom.ts's getLastPurchaseBatch / interface/pdm_sql.ts's getPartAttributesBatch key
// their results by this same stripped/canonical form regardless of which variant matched.
function stripLeadingZero(code: string): string {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
}

// LN's own item codes (ttdpur401100/tticpr007100's t_item) are 10 digits wide once the fixed
// 9-space storage prefix is stripped off - but PDM/LN's BOM lines can still hand back a shorter,
// un-padded form for the same part (confirmed live: PDM/the BOM explosion returns "150080038"
// for a component LN actually stores as "0150080038"). stripLeadingZero alone never catches this
// - it only ever *removes* a leading zero a code already has, never *adds* one back - so a code
// that's missing one was never looked up under the form LN would actually match, and silently
// came back with no price at all. Padding purely-numeric codes under 10 digits up to that width
// is the missing other half of the normalization; a code that's already 10+ digits or has
// non-digit characters (an assembly/internal code, not an LN item number) is left alone.
function zeroPadVariant(code: string): string | null {
    return /^\d+$/.test(code) && code.length < 10 ? code.padStart(10, "0") : null;
}

// Per-project label items (confirmed live: "QRCODE####", one per top assembly/machine) are keyed
// in LN by (project, code), not by a globally-unique bare code like everything else this file
// looks up - see interface/erp_bom.ts's getQrCodeCostsBatch for why these need their own lookup.
function qrKey(item: QrCodeKey): string {
    return `${item.project}\u0000${item.code}`;
}

interface BomLineRow {
    project: string;
    code: string;
    quantity: number;
}

/** Merges each top item's own BOM lines into one (project, code) -> summed-quantity set, the
 * same fold /hv/bom's flat view does across a project's possibly-several top assemblies. */
function mergeLines(project: string, groups: { code: string; quantity: number }[][]): BomLineRow[] {
    const merged = new Map<string, number>();
    for (const lines of groups) {
        for (const line of lines) {
            merged.set(line.code, (merged.get(line.code) ?? 0) + line.quantity);
        }
    }
    return [...merged].map(([code, quantity]) => ({ project, code, quantity }));
}

interface RawTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}

/** Leaf rows of a pre-order tree (no children, i.e. the next row isn't deeper), each already
 * carrying its total quantity across the whole exploded tree - exactly what the merged flat view
 * needs, so LN's side of that view is derived from its tree query instead of a second, separate
 * one. (PDM still needs its own separate flat call: getPdmBomTree carries no description, and
 * getPdmBomDetailed carries no hierarchy - neither is a strict superset of the other.) */
function leavesOf(tree: RawTreeLine[]): { code: string; quantity: number }[] {
    return tree
        .filter((node, index) => index === tree.length - 1 || tree[index + 1]!.level <= node.level)
        .map((node) => ({ code: node.code, quantity: node.totalQuantity }));
}

// Working shape while enriching/rolling up a project's tree - same fields as HvDbTreeRow minus
// `project`/`seq`, which are only assigned once the final per-project row order is settled.
interface TreeWorkingRow {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
    unitPrice: number | null;
    currency: string | null;
    lastPurchaseDate: string | null;
    isComputedCost: boolean;
    isPartialCost: boolean;
    estimatedUnitPrice: number | null;
    estimatedCurrency: string | null;
    estimatedCostDate: string | null;
    presentValueNic: number | null;
    presentValuePpi: number | null;
    rawMaterial: string | null;
    material: string | null;
    totalWeight: number | null;
    description: string | null;
}

/**
 * Rebuilds C:\db\hv.db from scratch - see interface/hv_db.ts for the schema and where each
 * column comes from. `--project HV08870[,HV08871,...]` narrows this to just those projects
 * (HvDb.replaceProjects/replaceProjectsTree instead of replaceAll/replaceAllTree), e.g. to redo
 * a single project after a one-off PdmThumbnailService.exe crash rather than the whole run;
 * `--limit N` (full-run mode only) caps it to the first N of listKnownProjectCodes's result;
 * `--dry-run` does everything but the final hv.db write. Otherwise, for every HV project LN
 * currently knows about (listKnownProjectCodes), resolves its top assembly/assemblies
 * (getProjectTopItems) and explodes each one's BOM from
 * both PDM and LN, feeding both the flattened/merged tables (PDM/LN, leaf-level codes only) and
 * the full tree ones (PDM_TREE/LN_TREE, every row including assemblies). PDM needs two separate
 * calls per top item (getPdmBomDetailed for the flat/leaf view + descriptions, getPdmBomTree for
 * hierarchy - see leavesOf's comment for why neither covers the other); LN only needs one
 * (getLnBomTree), since its flat view is just that same tree's leaves (leavesOf). Every (project,
 * code) line then gets enriched with that code's last purchase price/currency/date (LN) and
 * material/raw-material/weight (PDM EPDM variables), looked up once per unique code across the
 * whole run rather than once per project, since the same component recurs across many HV
 * projects. Tree rows that have children but no direct purchase price get a rolled-up one from
 * rollUpTreeCosts once all of a project's codes are enriched.
 */
export async function run(): Promise<void> {
    const dryRun = process.argv.includes("--dry-run");
    const limit = (() => {
        const idx = process.argv.indexOf("--limit");
        return idx !== -1 ? Number(process.argv[idx + 1]) : undefined;
    })();
    // Re-runs just the given project(s) instead of the full ~550-project sweep - e.g. after a
    // one-off PDM crash on a single project (service/PdmThumbnailService.exe access violation,
    // a corrupted file, a transient vault hiccup), re-fetching everything just to fix one row
    // would cost hours for no reason. Only this project's rows get deleted/re-inserted
    // (HvDb.replaceProjects/replaceProjectsTree) - every other project's data is left untouched.
    const targetProjects = (() => {
        const idx = process.argv.indexOf("--project");
        if (idx === -1) {
            return undefined;
        }
        const raw = process.argv[idx + 1];
        if (!raw) {
            throw new Error("--project requires a comma-separated list of project codes (e.g. --project HV08870)");
        }
        return raw.split(",").map((code) => code.trim().toUpperCase()).filter((code) => code.length > 0);
    })();

    const erp = new ErpSql();
    const pdmSql = new PdmSql();
    try {
        let projects = targetProjects ?? (await listKnownProjectCodes(erp));
        if (limit) {
            projects = projects.slice(0, limit);
        }
        console.log(
            targetProjects
                ? `buildHvDb: targeted run for ${projects.length} project(s): ${projects.join(", ")}`
                : `buildHvDb: ${projects.length} HV project(s) to process`,
        );

        const pdmLines: BomLineRow[] = [];
        const lnLines: BomLineRow[] = [];
        const pdmTreesByProject = new Map<string, RawTreeLine[]>();
        const lnTreesByProject = new Map<string, RawTreeLine[]>();
        // Description is PDM-sourced regardless of which table a row ends up in (see
        // interface/hv_db.ts) - getPdmBomDetailed gives it to us for free alongside quantity, so
        // it's captured here once per unique code rather than via a separate lookup pass.
        const descriptionByCode = new Map<string, string>();

        let processed = 0;
        for (const project of projects) {
            processed++;
            let topItems;
            try {
                topItems = await getProjectTopItems(erp, project);
            } catch (err) {
                console.error(`buildHvDb: failed to resolve top items for ${project}:`, err);
                continue;
            }
            if (topItems.length === 0) {
                continue;
            }

            try {
                const pdmGroups = await Promise.all(topItems.map((item) => getPdmBomDetailed(item.code)));
                for (const lines of pdmGroups) {
                    for (const line of lines) {
                        if (line.description) {
                            descriptionByCode.set(stripLeadingZero(line.code), line.description);
                        }
                    }
                }
                pdmLines.push(...mergeLines(project, pdmGroups));
            } catch (err) {
                console.error(`buildHvDb: PDM BOM failed for ${project}:`, err);
            }

            // PDM tree call, in addition to the flat one above - same top items, each with its
            // own level-0 root, concatenated in order like /hv/bom's tree view. Needed as a
            // separate call: see leavesOf's comment for why this can't also cover the flat side.
            try {
                const pdmTreeGroups = await Promise.all(topItems.map((item) => getPdmBomTree(item.code)));
                pdmTreesByProject.set(project, pdmTreeGroups.flat());
            } catch (err) {
                console.error(`buildHvDb: PDM BOM tree failed for ${project}:`, err);
            }

            // LN only needs the one (tree) call - its flat view is just this same tree's leaves.
            try {
                const lnTreeGroups = await Promise.all(topItems.map((item) => getLnBomTree(erp, item.code, item.rawMitm)));
                lnTreesByProject.set(project, lnTreeGroups.flat());
                lnLines.push(...mergeLines(project, lnTreeGroups.map(leavesOf)));
            } catch (err) {
                console.error(`buildHvDb: LN BOM tree failed for ${project}:`, err);
            }

            if (processed % 10 === 0 || processed === projects.length) {
                console.log(`buildHvDb: ${processed}/${projects.length} project(s) processed`);
            }
        }
        console.log(`buildHvDb: ${pdmLines.length} PDM line(s), ${lnLines.length} LN line(s) across all projects`);

        const treeNodeCount = [...pdmTreesByProject.values(), ...lnTreesByProject.values()].reduce(
            (sum, nodes) => sum + nodes.length,
            0,
        );
        console.log(`buildHvDb: ${treeNodeCount} tree row(s) (PDM + LN) across all projects`);

        // Every leading-zero variant of every code seen anywhere (flat or tree) go into the
        // batch lookups below - see stripLeadingZero's and zeroPadVariant's comments for why
        // neither direction alone is safe to assume covers every code family.
        const allCodes = new Set<string>();
        function addCode(code: string): void {
            allCodes.add(code);
            allCodes.add(stripLeadingZero(code));
            const padded = zeroPadVariant(code);
            if (padded) {
                allCodes.add(padded);
            }
        }
        for (const line of pdmLines) addCode(line.code);
        for (const line of lnLines) addCode(line.code);
        for (const nodes of pdmTreesByProject.values()) for (const node of nodes) addCode(node.code);
        for (const nodes of lnTreesByProject.values()) for (const node of nodes) addCode(node.code);
        console.log(`buildHvDb: ${allCodes.size} unique code variant(s) to enrich`);

        // QR-code label items, collected separately (with their owning project, unlike allCodes
        // above) since they need interface/erp_bom.ts's getQrCodeCostsBatch, not getLastPurchaseBatch.
        const allQrItems = new Map<string, QrCodeKey>();
        function addQrItem(project: string, code: string): void {
            if (code.startsWith("QRCODE")) {
                allQrItems.set(qrKey({ project, code }), { project, code });
            }
        }
        for (const line of pdmLines) addQrItem(line.project, line.code);
        for (const line of lnLines) addQrItem(line.project, line.code);
        for (const [project, nodes] of pdmTreesByProject) for (const node of nodes) addQrItem(project, node.code);
        for (const [project, nodes] of lnTreesByProject) for (const node of nodes) addQrItem(project, node.code);
        console.log(`buildHvDb: ${allQrItems.size} unique (project, QR-code label) pair(s) to enrich`);

        console.log("buildHvDb: looking up last purchase price/currency (LN)...");
        const lastPurchaseByCode = await getLastPurchaseBatch(erp, [...allCodes]);
        console.log(`buildHvDb: found a last purchase for ${lastPurchaseByCode.size} code(s)`);

        console.log("buildHvDb: looking up QR-code label prices (LN)...");
        const qrResultsByKey: Map<string, QrCodeCost> =
            allQrItems.size > 0 ? await getQrCodeCostsBatch(erp, [...allQrItems.values()]) : new Map();
        console.log(`buildHvDb: found a price for ${qrResultsByKey.size} QR-code label(s)`);

        console.log("buildHvDb: looking up material/raw-material/weight (PDM)...");
        const attributesByCode = await pdmSql.getPartAttributesBatch([...allCodes]);
        console.log(`buildHvDb: found PDM attributes for ${attributesByCode.size} code(s)`);

        function enrich(lines: BomLineRow[]): HvDbRow[] {
            return lines.map((line) => {
                const normalized = stripLeadingZero(line.code);
                const lastPurchase = lastPurchaseByCode.get(normalized);
                const attributes = attributesByCode.get(normalized);
                const qr = line.code.startsWith("QRCODE") ? qrResultsByKey.get(qrKey({ project: line.project, code: line.code })) : undefined;
                return {
                    project: line.project,
                    code: line.code,
                    quantity: line.quantity,
                    lastPurchaseUnitPrice: qr && !qr.isEstimate ? qr.unitPrice : lastPurchase?.unitPrice ?? null,
                    currency: qr && !qr.isEstimate ? qr.currency : lastPurchase?.currency ?? null,
                    lastPurchaseDate: qr && !qr.isEstimate ? qr.date : lastPurchase?.orderDate ?? null,
                    // Filled in by the estimated-cost fallback pass below, once it's known which
                    // rows are still unpriced after this - left null here, not computed yet -
                    // except a QR-code label whose only price IS that estimate, resolved already.
                    estimatedUnitPrice: qr?.isEstimate ? qr.unitPrice : null,
                    estimatedCurrency: qr?.isEstimate ? qr.currency : null,
                    estimatedCostDate: qr?.isEstimate ? qr.date : null,
                    // Filled in by the present-value pass below, after the estimated-cost
                    // fallback (its own last-resort price source) has been resolved.
                    presentValueNic: null,
                    presentValuePpi: null,
                    rawMaterial: attributes?.rawMaterial ?? null,
                    material: attributes?.material ?? null,
                    totalWeight: attributes?.totalWeight ?? null,
                    description: descriptionByCode.get(normalized) ?? null,
                };
            });
        }

        function enrichTree(treesByProject: Map<string, RawTreeLine[]>): HvDbTreeRow[] {
            const result: HvDbTreeRow[] = [];
            for (const [project, rawNodes] of treesByProject) {
                const working: TreeWorkingRow[] = rawNodes.map((node) => {
                    const normalized = stripLeadingZero(node.code);
                    const lastPurchase = lastPurchaseByCode.get(normalized);
                    const attributes = attributesByCode.get(normalized);
                    const qr = node.code.startsWith("QRCODE") ? qrResultsByKey.get(qrKey({ project, code: node.code })) : undefined;
                    return {
                        level: node.level,
                        code: node.code,
                        ownQuantity: node.ownQuantity,
                        totalQuantity: node.totalQuantity,
                        unitPrice: qr && !qr.isEstimate ? qr.unitPrice : lastPurchase?.unitPrice ?? null,
                        currency: qr && !qr.isEstimate ? qr.currency : lastPurchase?.currency ?? null,
                        lastPurchaseDate: qr && !qr.isEstimate ? qr.date : lastPurchase?.orderDate ?? null,
                        isComputedCost: false,
                        isPartialCost: false,
                        estimatedUnitPrice: qr?.isEstimate ? qr.unitPrice : null,
                        estimatedCurrency: qr?.isEstimate ? qr.currency : null,
                        estimatedCostDate: qr?.isEstimate ? qr.date : null,
                        presentValueNic: null,
                        presentValuePpi: null,
                        rawMaterial: attributes?.rawMaterial ?? null,
                        material: attributes?.material ?? null,
                        totalWeight: attributes?.totalWeight ?? null,
                        description: descriptionByCode.get(normalized) ?? null,
                    };
                });
                rollUpTreeCosts(working);
                working.forEach((node, seq) => {
                    result.push({ project, seq, ...node });
                });
            }
            return result;
        }

        const pdmRows = enrich(pdmLines);
        const lnRows = enrich(lnLines);
        console.log(
            `buildHvDb: description coverage - PDM ${pdmRows.filter((r) => r.description).length}/${pdmRows.length}, ` +
                `LN ${lnRows.filter((r) => r.description).length}/${lnRows.length}`,
        );

        const pdmTreeRows = enrichTree(pdmTreesByProject);
        const lnTreeRows = enrichTree(lnTreesByProject);
        console.log(
            `buildHvDb: tree cost rollup - PDM ${pdmTreeRows.filter((r) => r.isComputedCost).length}/${pdmTreeRows.length} ` +
                `node(s) got a computed cost, LN ${lnTreeRows.filter((r) => r.isComputedCost).length}/${lnTreeRows.length}`,
        );

        // Estimated-cost fallback - LN's standard cost (tticpr007100, via getItemCostBatch) for
        // whatever still has no price after real purchases + tree rollup, e.g. cheap standard
        // hardware that's never been through an individual purchase order. Deliberately scoped to
        // only the codes still unpriced at this point, and deliberately run *after* rollUpTreeCosts
        // rather than fed into it - rollUpTreeCosts only ever sums real/rolled-up prices, never an
        // estimate, so a generic standing cost for one component can't quietly inflate a parent
        // assembly's computed total.
        const stillUnpriced = new Set<string>();
        function addIfUnpriced(code: string, price: number | null): void {
            if (price === null) {
                stillUnpriced.add(code);
                stillUnpriced.add(stripLeadingZero(code));
            }
        }
        for (const row of pdmRows) addIfUnpriced(row.code, row.lastPurchaseUnitPrice);
        for (const row of lnRows) addIfUnpriced(row.code, row.lastPurchaseUnitPrice);
        for (const row of pdmTreeRows) addIfUnpriced(row.code, row.unitPrice);
        for (const row of lnTreeRows) addIfUnpriced(row.code, row.unitPrice);
        console.log(`buildHvDb: ${stillUnpriced.size} code variant(s) with no price at all - checking LN's standard cost...`);

        const estimatedCostByCode = await getItemCostBatch(erp, [...stillUnpriced]);
        console.log(`buildHvDb: found a standard/estimated cost for ${estimatedCostByCode.size} of them`);

        let pdmEstimated = 0;
        for (const row of pdmRows) {
            if (row.lastPurchaseUnitPrice !== null) continue;
            const estimate = estimatedCostByCode.get(stripLeadingZero(row.code));
            if (estimate) {
                row.estimatedUnitPrice = estimate.unitPrice;
                row.estimatedCurrency = estimate.currency;
                row.estimatedCostDate = estimate.date;
                pdmEstimated++;
            }
        }
        let lnEstimated = 0;
        for (const row of lnRows) {
            if (row.lastPurchaseUnitPrice !== null) continue;
            const estimate = estimatedCostByCode.get(stripLeadingZero(row.code));
            if (estimate) {
                row.estimatedUnitPrice = estimate.unitPrice;
                row.estimatedCurrency = estimate.currency;
                row.estimatedCostDate = estimate.date;
                lnEstimated++;
            }
        }
        let pdmTreeEstimated = 0;
        for (const row of pdmTreeRows) {
            if (row.unitPrice !== null) continue;
            const estimate = estimatedCostByCode.get(stripLeadingZero(row.code));
            if (estimate) {
                row.estimatedUnitPrice = estimate.unitPrice;
                row.estimatedCurrency = estimate.currency;
                row.estimatedCostDate = estimate.date;
                pdmTreeEstimated++;
            }
        }
        let lnTreeEstimated = 0;
        for (const row of lnTreeRows) {
            if (row.unitPrice !== null) continue;
            const estimate = estimatedCostByCode.get(stripLeadingZero(row.code));
            if (estimate) {
                row.estimatedUnitPrice = estimate.unitPrice;
                row.estimatedCurrency = estimate.currency;
                row.estimatedCostDate = estimate.date;
                lnTreeEstimated++;
            }
        }
        console.log(
            `buildHvDb: estimated-cost fallback applied - PDM ${pdmEstimated} row(s), LN ${lnEstimated} row(s), ` +
                `PDM_TREE ${pdmTreeEstimated} node(s), LN_TREE ${lnTreeEstimated} node(s)`,
        );

        // Present value (today's EUR equivalent, NIC/PPI-corrected) - from whatever price is
        // available (a real purchase first, the estimated-cost fallback above otherwise), so this
        // runs last. One live rate fetch covers every row; interface/presentValue.ts's own fixed
        // rate handles legacy euro-area currencies like ITL without a network call.
        console.log("buildHvDb: fetching live EUR exchange rates for present-value conversion...");
        const eurRates = await fetchEurRates();
        console.log(`buildHvDb: got ${Object.keys(eurRates.rates).length} exchange rate(s) as of ${eurRates.date}`);

        for (const row of pdmRows) {
            const pv =
                row.lastPurchaseUnitPrice !== null
                    ? computePresentValues(
                          { price: row.lastPurchaseUnitPrice, currency: row.currency, date: row.lastPurchaseDate },
                          eurRates.rates,
                      )
                    : computePresentValues(
                          { price: row.estimatedUnitPrice, currency: row.estimatedCurrency, date: row.estimatedCostDate },
                          eurRates.rates,
                      );
            row.presentValueNic = pv.presentValueNic;
            row.presentValuePpi = pv.presentValuePpi;
        }
        for (const row of lnRows) {
            const pv =
                row.lastPurchaseUnitPrice !== null
                    ? computePresentValues(
                          { price: row.lastPurchaseUnitPrice, currency: row.currency, date: row.lastPurchaseDate },
                          eurRates.rates,
                      )
                    : computePresentValues(
                          { price: row.estimatedUnitPrice, currency: row.estimatedCurrency, date: row.estimatedCostDate },
                          eurRates.rates,
                      );
            row.presentValueNic = pv.presentValueNic;
            row.presentValuePpi = pv.presentValuePpi;
        }
        for (const row of pdmTreeRows) {
            const pv =
                row.unitPrice !== null
                    ? computePresentValues(
                          { price: row.unitPrice, currency: row.currency, date: row.lastPurchaseDate },
                          eurRates.rates,
                      )
                    : computePresentValues(
                          { price: row.estimatedUnitPrice, currency: row.estimatedCurrency, date: row.estimatedCostDate },
                          eurRates.rates,
                      );
            row.presentValueNic = pv.presentValueNic;
            row.presentValuePpi = pv.presentValuePpi;
        }
        for (const row of lnTreeRows) {
            const pv =
                row.unitPrice !== null
                    ? computePresentValues(
                          { price: row.unitPrice, currency: row.currency, date: row.lastPurchaseDate },
                          eurRates.rates,
                      )
                    : computePresentValues(
                          { price: row.estimatedUnitPrice, currency: row.estimatedCurrency, date: row.estimatedCostDate },
                          eurRates.rates,
                      );
            row.presentValueNic = pv.presentValueNic;
            row.presentValuePpi = pv.presentValuePpi;
        }

        if (dryRun) {
            console.log("buildHvDb: --dry-run, not writing to hv.db");
            return;
        }

        const hvDb = new HvDb();
        try {
            if (targetProjects) {
                hvDb.replaceProjects("PDM", targetProjects, pdmRows);
                hvDb.replaceProjects("LN", targetProjects, lnRows);
                hvDb.replaceProjectsTree("PDM_TREE", targetProjects, pdmTreeRows);
                hvDb.replaceProjectsTree("LN_TREE", targetProjects, lnTreeRows);
            } else {
                hvDb.replaceAll("PDM", pdmRows);
                hvDb.replaceAll("LN", lnRows);
                hvDb.replaceAllTree("PDM_TREE", pdmTreeRows);
                hvDb.replaceAllTree("LN_TREE", lnTreeRows);
            }
        } finally {
            hvDb.close();
        }
        console.log(
            `buildHvDb: wrote ${pdmRows.length} row(s) into PDM, ${lnRows.length} into LN, ` +
                `${pdmTreeRows.length} into PDM_TREE, ${lnTreeRows.length} into LN_TREE` +
                (targetProjects ? ` (scoped to ${targetProjects.join(", ")})` : ""),
        );
    } finally {
        await erp.close();
        await pdmSql.close();
    }
}

if (require.main === module) {
    run().catch((err) => {
        console.error("buildHvDb failed:", err);
        process.exitCode = 1;
    });
}
