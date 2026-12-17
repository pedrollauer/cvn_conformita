import { ErpSql } from "./erp_sql";
export interface LnBomLine {
    code: string;
    quantity: number;
}
export interface ItemCost {
    code: string;
    currency: string;
    estimatedCost: number;
    estimatedMaterialCost: number;
    estimatedOperationCost: number;
    actualCost: number;
    actualMaterialCost: number;
    actualOperationCost: number;
}
/**
 * LN's standard cost price for a single item - tticpr007100 ("Item - Cost Price"), cost set 1
 * (the set LN's own cost reporting uses; sets 2/3 are alternate/simulation sets, seen all-zero
 * for every item checked so far). Returns both the estimated cost (material + operation, kept
 * current by LN's cost calculation run) and the actual cost (only populated once production has
 * posted real costs for the item - 0 until then, e.g. a newly costed item). Null if the item has
 * no row in tticpr007100 at all (never costed).
 */
export declare function getItemCost(erp: ErpSql, code: string): Promise<ItemCost | null>;
export interface EstimatedItemCost {
    /** actualCost (posted from real production activity) when available, else estimatedCost (LN's
     * standing standard cost) - estimatedCost is what's actually populated for most purchased-only
     * items like hardware, since there's no production operation for actualCost to post against. */
    unitPrice: number;
    currency: string;
    /** t_ltcp ("last cost calculation") - ISO 8601, when LN's cost run last (re)computed this
     * price. The only date field on tticpr007100 that's actually meaningful: the other datetime
     * column (t_lcda, a generic "last changed" audit field) comes back as the Baan/Infor epoch
     * sentinel 1970-01-01 for rows checked so far, i.e. effectively unset. Confirmed live this can
     * be years stale (one real code's estimate was last calculated in 2020) - surfaced so a
     * standing estimate's age is visible, same as lastPurchaseDate is for a real purchase. Null
     * on the rare row where t_ltcp itself is unset - never guessed as "epoch" or "now". */
    date: string | null;
}
/**
 * getItemCost for many codes at once, collapsed to just the one number scripts/buildHvDb.ts and
 * scripts/patchLastPurchasePrices.ts actually want (unlike getItemCost's full ItemCost breakdown,
 * kept as-is for /api/cost's detailed display) - same one-query-per-chunk shape as
 * getLastPurchaseBatch, for the same reason (the estimated-cost fallback pass runs over tens of
 * thousands of codes at once). tticpr007100's own t_item column turned out to mix two formats
 * when sampled live: ~98% zero-padded 13-character codes (a different, unrelated item namespace
 * this codebase never looks up) and the rest "9 spaces + code" at varying total lengths - the
 * same convention ttcibd001100/ttdpur401100 use elsewhere in this file, confirmed live for actual
 * HV-project component codes. Matched the safe way ttcibd001100 already does
 * (`t_item IN (@code, SPACE(9) + @code)`) rather than assuming only one form, learning from
 * getLastPurchaseBatch's former `code.padStart(19, " ")` bug - a bare %-wildcard LIKE/LTRIM scan
 * would also lose the index tticpr007100's own primary key gives an exact-match lookup.
 */
export declare function getItemCostBatch(erp: ErpSql, codes: string[]): Promise<Map<string, EstimatedItemCost>>;
export interface LastPurchase {
    orderNumber: string;
    /** When the purchase order line was placed - ISO 8601. */
    orderDate: string;
    quantity: number;
    unitPrice: number;
    currency: string;
}
/**
 * The most recent purchase order line for an item - ttdpur401100 ("Purchase Order Line"), joined
 * to its order header (ttdpur400100) for the order's currency. tticpr007100's cost price
 * (getItemCost) is LN's calculated/standard cost, which can be stale for a part that hasn't been
 * repriced in years; this is what the part actually last sold for and when, which is what you
 * need to inflate/re-price it to today. Null if the item has never been on a purchase order.
 */
export declare function getLastPurchase(erp: ErpSql, code: string): Promise<LastPurchase | null>;
/**
 * getLastPurchase for many codes at once - one ROW_NUMBER()-ranked query per
 * LAST_PURCHASE_CHUNK_SIZE-sized chunk instead of one query per code, so a run over thousands of
 * codes (scripts/buildHvDb.ts) costs a handful of cheap, index-backed lookups over ttdpur401100
 * instead of thousands of them (or one pathologically slow non-sargable scan - see
 * ITEM_CODE_LEADING_SPACES). Codes with no purchase order line at all (under either leading-zero
 * variant) are simply absent from the result map.
 */
export declare function getLastPurchaseBatch(erp: ErpSql, codes: string[]): Promise<Map<string, LastPurchase>>;
export interface QrCodeKey {
    project: string;
    code: string;
}
export interface QrCodeCost {
    /** A real purchase price if this exact (project, code) pair was ever bought, LN's standing
     * cost (tticpr007100) otherwise. */
    unitPrice: number;
    currency: string;
    /** Purchase order date, or (when unitPrice came from the standing-cost fallback) LN's last
     * cost-calculation date - null if that date itself was never set. */
    date: string | null;
    /** true when unitPrice is the standing-cost fallback rather than a real purchase - same
     * meaning as every other "estimated" flag in this codebase. */
    isEstimate: boolean;
}
/**
 * Real purchase price (ttdpur401100) first, LN's standing cost (tticpr007100) otherwise, for a
 * batch of per-project label items - see QrCodeKey's comment for why these need their own lookup
 * instead of getLastPurchaseBatch/getItemCostBatch. Unlike every other code this file looks up,
 * the bare code alone isn't globally unique (the same "QRCODE####" suffix is only meaningful
 * paired with the project that owns it), so the result is keyed by `${project}\u0000${code}`
 * rather than by code alone - callers build/parse that key themselves (no exported helper, since
 * it's only ever used right next to where the pair is already in hand).
 */
export declare function getQrCodeCostsBatch(erp: ErpSql, items: QrCodeKey[]): Promise<Map<string, QrCodeCost>>;
export interface CrossProjectCost {
    unitPrice: number;
    currency: string;
    date: string | null;
    isEstimate: boolean;
    /** The exact t_item this match came from (e.g. "HW06784  215610007358") - kept for
     * diagnostics/logging, since this is the one lookup in this file where the match genuinely
     * came from a different item record than the bare code alone would suggest. */
    matchedItem: string;
}
/**
 * The broadest fallback this file offers: for a batch of bare codes with no price under any
 * narrower lookup, finds the most-recently-dated purchase (ttdpur401100) or, failing that, the
 * most-recently-calculated standing cost (tticpr007100) among ALL item records ending in that
 * code - regardless of which project's prefix precedes it. Confirmed live: "215610007358" has no
 * price under its own project's prefix pattern in isolation from the rest of this file's tiers,
 * but 40+ other projects have each purchased/costed the identical part under their own prefix -
 * the same physical component is clearly being re-quoted project to project, so borrowing the
 * most recent of those prices is far more useful than leaving the row blank. Keyed by the bare
 * code (not project-scoped like getQrCodeCostsBatch) - this result is meant to apply to that code
 * wherever it shows up in hv.db, not just the one project that happened to trigger the lookup.
 */
export declare function getCrossProjectCostBatch(erp: ErpSql, codes: string[]): Promise<Map<string, CrossProjectCost>>;
export interface ProjectTopItem {
    /** The real item code alone, e.g. "3815806630" - what PDM's own BOM file is keyed by. */
    code: string;
    /**
     * ttipcs025100.t_item exactly as stored (project code + padding + item code, e.g.
     * "HV09250  3815806630") - what ttibom010100.t_mitm is actually keyed by for a project's own
     * top assembly (confirmed by data_raw/script.sql's and scripts/syncProjects.ts's Seed CTEs,
     * both of which insert this raw value untouched as their BOM-explosion seed). LN's own BOM
     * lookup needs this exact raw form, not `code` - see getLnBom/getLnBomTree's `rawMitm` param.
     */
    rawMitm: string;
}
/**
 * Every distinct HV project code LN knows about, straight from ttipcs025100 - the same table
 * getProjectTopItems resolves a single code against, so anything returned here is guaranteed to
 * be a code /hv/bom can actually look up. Deliberately not sourced from code_project (the local
 * SQLite sync table scripts/syncProjects.ts builds): that table only exists after the sync job
 * has run at least once, and querying LN directly costs nothing more than the lookup itself does.
 */
export declare function listKnownProjectCodes(erp: ErpSql): Promise<string[]>;
/**
 * Resolves an HV project code (e.g. "HV09250") to its real top-level item code(s) (e.g.
 * "3815806630") via LN's ttipcs025100 (t_cprj -> t_item) - the same project table
 * scripts/syncProjects.ts seeds its leaf explosion from. LN stores t_item as the project code and
 * the real item code concatenated with padding in one fixed-width field (e.g.
 * "HV09250  3815806630"); PDM's own file for that assembly is just the real item code alone, with
 * no project prefix at all (confirmed against the live vault: PDM has "3815806630.SLDASM", not
 * anything starting with "HV09250").
 *
 * A project can have many ttipcs025100 rows, not just one - most are sub-modules/components
 * (e.g. "HV08884  ROB5572002", "HV08884  DAT5574001"), not independent top assemblies, but a
 * project can genuinely have more than one real machine too (confirmed against the live vault:
 * HV08884 has four, "3455405569"/"3455405571"/"3455805568"/"3455805570"). Only codes starting
 * with "3" - Cavanna's top-level machine code convention - are returned; everything else is a
 * sub-module reachable through one of those machines' own BOM, not a separate root. Empty array
 * if the project isn't found or has no "3"-prefixed item.
 */
export declare function getProjectTopItems(erp: ErpSql, projectCode: string): Promise<ProjectTopItem[]>;
export interface LnBomTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}
/**
 * Same recursive BOM explosion as getLnBom, but every row (not just leaves), in the LN
 * counterpart to getPdmBomTree's pre-order tree. `Path_pono` - the BOM position number,
 * zero-padded and concatenated once per level - is data_raw/script.sql's V15 technique for
 * forcing a proper depth-first ORDER BY out of a recursive CTE, which SQL Server otherwise
 * evaluates level-by-level rather than parent-then-children. `code` isn't itself a BOM component
 * of itself in ttibom010100, so the level-0 root row is prepended in JS - same convention
 * getPdmBomTree uses.
 *
 * `rawMitm`, when given, seeds the explosion with that exact ttibom010100.t_mitm value instead
 * of looking `code` up in ttcibd001100 - required for an HV project's own top-level machine item,
 * whose t_mitm is the raw, project-prefixed ttipcs025100.t_item (see ProjectTopItem), not the
 * bare item code ttcibd001100 would resolve `code` to.
 */
export declare function getLnBomTree(erp: ErpSql, code: string, rawMitm?: string): Promise<LnBomTreeLine[]>;
/**
 * Flat (leaf-level) BOM for a single ERP item code - ported from distinta.sql, which hardcoded
 * the item in a @Lista list (@SelectionOption = 1, single-item case only). Same recursive
 * explosion as scripts/syncProjects.ts's fetchLeafProjectPairs, scoped to one code and returning
 * (code, summed quantity) instead of (code, project number).
 *
 * Written as one SELECT ... WITH batch (no temp tables/INSERT/DROP, unlike distinta.sql) so it
 * stays inside ErpSql.query's read-only statement check.
 *
 * `rawMitm`, when given, seeds the explosion with that exact ttibom010100.t_mitm value instead
 * of looking `code` up in ttcibd001100 - see getLnBomTree's doc comment for why that's needed for
 * an HV project's own top-level machine item.
 */
export declare function getLnBom(erp: ErpSql, code: string, rawMitm?: string): Promise<LnBomLine[]>;
//# sourceMappingURL=erp_bom.d.ts.map