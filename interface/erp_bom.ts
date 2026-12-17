import { ErpSql } from "./erp_sql";
import { loadBlowRegardlessPrefixes, blowRegardlessParams, blowRegardlessClause } from "./blowRegardless";
import { loadNeverBlowBeyondPrefixes, neverBlowBeyondParams, neverBlowBeyondClause } from "./neverBlowBeyond";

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

interface ItemCostRow {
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
export async function getItemCost(erp: ErpSql, code: string): Promise<ItemCost | null> {
    const rows = await erp.query<ItemCostRow>(
        `SELECT
            LTRIM(RTRIM(t_item)) AS code,
            t_ccur AS currency,
            t_ecpr_1 AS estimatedCost,
            t_emtc_1 AS estimatedMaterialCost,
            t_eopc_1 AS estimatedOperationCost,
            t_acpr_1 AS actualCost,
            t_amtc_1 AS actualMaterialCost,
            t_aopc_1 AS actualOperationCost
         FROM [erpdb].[dbo].[tticpr007100]
         WHERE LTRIM(RTRIM(t_item)) = @code`,
        { code: code.trim() },
    );
    return rows[0] ?? null;
}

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

interface ItemCostBatchRow {
    rawItem: string;
    currency: string | null;
    estimatedCost: number;
    actualCost: number;
    lastCostCalc: Date | null;
}

// Each code contributes 2 bound params (as-given + 9-space-padded, see the function's own
// comment), so a generous chunk size still leaves headroom under SQL Server's ~2100-param cap.
const ITEM_COST_CHUNK_SIZE = 1000;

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
export async function getItemCostBatch(erp: ErpSql, codes: string[]): Promise<Map<string, EstimatedItemCost>> {
    const result = new Map<string, EstimatedItemCost>();
    const uniqueCodes = [...new Set(codes.map((code) => code.trim()))];

    for (let i = 0; i < uniqueCodes.length; i += ITEM_COST_CHUNK_SIZE) {
        const chunk = uniqueCodes.slice(i, i + ITEM_COST_CHUNK_SIZE);
        const params: Record<string, unknown> = {};
        const placeholders = chunk.flatMap((code, idx) => {
            const asGivenKey = `g${idx}`;
            const paddedKey = `p${idx}`;
            params[asGivenKey] = code;
            params[paddedKey] = " ".repeat(9) + code;
            return [`@${asGivenKey}`, `@${paddedKey}`];
        });

        const rows = await erp.query<ItemCostBatchRow>(
            `SELECT
                t_item AS rawItem,
                t_ccur AS currency,
                t_ecpr_1 AS estimatedCost,
                t_acpr_1 AS actualCost,
                t_ltcp AS lastCostCalc
             FROM [erpdb].[dbo].[tticpr007100]
             WHERE t_item IN (${placeholders.join(", ")})`,
            params,
        );

        for (const row of rows) {
            const unitPrice = row.actualCost > 0 ? row.actualCost : row.estimatedCost;
            if (!(unitPrice > 0)) {
                continue;
            }
            result.set(stripLeadingZero(row.rawItem.trim()), {
                unitPrice,
                currency: row.currency?.trim() ?? "",
                date: row.lastCostCalc ? row.lastCostCalc.toISOString() : null,
            });
        }
    }

    return result;
}

export interface LastPurchase {
    orderNumber: string;
    /** When the purchase order line was placed - ISO 8601. */
    orderDate: string;
    quantity: number;
    unitPrice: number;
    currency: string;
}

interface LastPurchaseRow {
    orderNumber: string;
    orderDate: Date;
    quantity: number;
    unitPrice: number;
    currency: string | null;
}

/**
 * The most recent purchase order line for an item - ttdpur401100 ("Purchase Order Line"), joined
 * to its order header (ttdpur400100) for the order's currency. tticpr007100's cost price
 * (getItemCost) is LN's calculated/standard cost, which can be stale for a part that hasn't been
 * repriced in years; this is what the part actually last sold for and when, which is what you
 * need to inflate/re-price it to today. Null if the item has never been on a purchase order.
 */
export async function getLastPurchase(erp: ErpSql, code: string): Promise<LastPurchase | null> {
    const rows = await erp.query<LastPurchaseRow>(
        `SELECT TOP 1
            LTRIM(RTRIM(l.t_orno)) AS orderNumber,
            l.t_odat AS orderDate,
            l.t_qoor AS quantity,
            l.t_pric AS unitPrice,
            h.t_ccur AS currency
         FROM [erpdb].[dbo].[ttdpur401100] AS l
         LEFT JOIN [erpdb].[dbo].[ttdpur400100] AS h ON h.t_orno = l.t_orno
         WHERE LTRIM(RTRIM(l.t_item)) = @code
         ORDER BY l.t_odat DESC`,
        { code: code.trim() },
    );
    const row = rows[0];
    if (!row) {
        return null;
    }
    return {
        orderNumber: row.orderNumber,
        orderDate: row.orderDate.toISOString(),
        quantity: row.quantity,
        unitPrice: row.unitPrice,
        currency: row.currency?.trim() ?? "",
    };
}

interface LastPurchaseBatchRow {
    rawItem: string;
    orderNumber: string;
    orderDate: Date;
    quantity: number;
    unitPrice: number;
    currency: string | null;
}

// ttdpur401100 is 1.4M+ rows, and its t_item is always exactly 9 spaces followed by the item
// code (e.g. "         7311001871") - NOT padded to a fixed total width. Confirmed live across
// a 2000-row sample spanning codeLen 4/5/10/11 (and separately for a 12-digit code): leading
// spaces was 9 in every case, total length varied with the code's own length. This used to be
// `code.padStart(19, " ")`, which only happened to work for the dominant 10-digit case
// (9 + 10 = 19) and silently missed every other code length - e.g. a 12-digit code needs
// 9 + 12 = 21 total and padStart(19) on an already-12-char string pads to just 19 (7 spaces,
// not 9), so it never matched and the code looked like it had no purchase history at all. Same
// "9 spaces + code" convention ttcibd001100's own item column already uses elsewhere in this
// file (see getLnBom/getLnBomTree's `SPACE(9) + @code`). Matching this padded form directly
// rather than LTRIM/RTRIM-ing the column is what keeps this sargable: confirmed live, a padded
// equality lookup took ~20-300ms where the LTRIM/RTRIM equivalent forced a full scan that didn't
// return within minutes for a realistic multi-hundred-code batch.
const ITEM_CODE_LEADING_SPACES = 9;

// Each code is a single bound param here, so a generous chunk size still leaves headroom under
// SQL Server's ~2100-parameter cap.
const LAST_PURCHASE_CHUNK_SIZE = 1000;

// "ERP strips a leading zero PDM keeps" is the common case, not a universal rule - some code
// families (e.g. "01*") turned out to keep their leading zero on the ERP side too, so a code
// that's always been looked up post-strip (buildHvDb.ts's old behaviour) silently never matched
// for that family. The caller is expected to pass BOTH the as-given code and its stripped form
// as separate entries when they differ, so whichever one ttdpur401100 actually recognizes wins;
// the result is then keyed by the stripped/canonical form regardless of which variant matched,
// so a caller can always look a code up the same way it looks up getPartAttributesBatch results.
function stripLeadingZero(code: string): string {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
}

/**
 * getLastPurchase for many codes at once - one ROW_NUMBER()-ranked query per
 * LAST_PURCHASE_CHUNK_SIZE-sized chunk instead of one query per code, so a run over thousands of
 * codes (scripts/buildHvDb.ts) costs a handful of cheap, index-backed lookups over ttdpur401100
 * instead of thousands of them (or one pathologically slow non-sargable scan - see
 * ITEM_CODE_LEADING_SPACES). Codes with no purchase order line at all (under either leading-zero
 * variant) are simply absent from the result map.
 */
export async function getLastPurchaseBatch(erp: ErpSql, codes: string[]): Promise<Map<string, LastPurchase>> {
    const result = new Map<string, LastPurchase>();
    const uniqueCodes = [...new Set(codes.map((code) => code.trim()))];

    for (let i = 0; i < uniqueCodes.length; i += LAST_PURCHASE_CHUNK_SIZE) {
        const chunk = uniqueCodes.slice(i, i + LAST_PURCHASE_CHUNK_SIZE);
        const params: Record<string, unknown> = {};
        const placeholders = chunk.map((code, idx) => {
            const key = `c${idx}`;
            params[key] = " ".repeat(ITEM_CODE_LEADING_SPACES) + code;
            return `@${key}`;
        });

        const rows = await erp.query<LastPurchaseBatchRow>(
            `WITH Ranked AS (
                SELECT
                    l.t_item AS rawItem,
                    LTRIM(RTRIM(l.t_orno)) AS orderNumber,
                    l.t_odat AS orderDate,
                    l.t_qoor AS quantity,
                    l.t_pric AS unitPrice,
                    ROW_NUMBER() OVER (PARTITION BY l.t_item ORDER BY l.t_odat DESC) AS rn
                FROM [erpdb].[dbo].[ttdpur401100] AS l
                WHERE l.t_item IN (${placeholders.join(", ")})
             )
             SELECT r.rawItem, r.orderNumber, r.orderDate, r.quantity, r.unitPrice, h.t_ccur AS currency
             FROM Ranked AS r
             LEFT JOIN [erpdb].[dbo].[ttdpur400100] AS h ON h.t_orno = r.orderNumber
             WHERE r.rn = 1`,
            params,
        );

        for (const row of rows) {
            result.set(stripLeadingZero(row.rawItem.trim()), {
                orderNumber: row.orderNumber,
                orderDate: row.orderDate.toISOString(),
                quantity: row.quantity,
                unitPrice: row.unitPrice,
                currency: row.currency?.trim() ?? "",
            });
        }
    }

    return result;
}

interface LnBomRow {
    code: string;
    quantity: number;
}

interface ProjectTopItemRow {
    t_item: string;
}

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

interface ProjectCodeRow {
    t_cprj: string;
}

/**
 * Every distinct HV project code LN knows about, straight from ttipcs025100 - the same table
 * getProjectTopItems resolves a single code against, so anything returned here is guaranteed to
 * be a code /hv/bom can actually look up. Deliberately not sourced from code_project (the local
 * SQLite sync table scripts/syncProjects.ts builds): that table only exists after the sync job
 * has run at least once, and querying LN directly costs nothing more than the lookup itself does.
 */
export async function listKnownProjectCodes(erp: ErpSql): Promise<string[]> {
    const rows = await erp.query<ProjectCodeRow>(
        `SELECT DISTINCT LTRIM(RTRIM(p.t_cprj)) AS t_cprj
         FROM [erpdb].[dbo].[ttipcs025100] AS p
         WHERE p.t_cprj >= 'HV00000' AND p.t_cprj < 'HW00000'
         ORDER BY t_cprj`,
    );
    return rows.map((row) => row.t_cprj);
}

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
export async function getProjectTopItems(erp: ErpSql, projectCode: string): Promise<ProjectTopItem[]> {
    const rows = await erp.query<ProjectTopItemRow>(
        `SELECT p.t_item
         FROM [erpdb].[dbo].[ttipcs025100] AS p
         WHERE LTRIM(RTRIM(p.t_cprj)) = @projectCode`,
        { projectCode: projectCode.trim() },
    );
    const trimmedProjectCode = projectCode.trim();
    const items: ProjectTopItem[] = [];
    for (const row of rows) {
        const rawItem = row.t_item;
        const withoutPrefix = rawItem.startsWith(trimmedProjectCode) ? rawItem.slice(trimmedProjectCode.length) : rawItem;
        const cleaned = withoutPrefix.trim();
        if (cleaned.startsWith("3")) {
            items.push({ code: cleaned, rawMitm: rawItem });
        }
    }
    return items;
}

export interface LnBomTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}

interface LnBomTreeRow {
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
export async function getLnBomTree(erp: ErpSql, code: string, rawMitm?: string): Promise<LnBomTreeLine[]> {
    const blowPrefixes = loadBlowRegardlessPrefixes();
    const parentBlow = blowRegardlessClause("p.sitm_clean", blowPrefixes.length);

    const neverBlowPrefixes = loadNeverBlowBeyondPrefixes();
    const parentNeverBlow = neverBlowBeyondClause("p.sitm_clean", neverBlowPrefixes.length);

    const rows = await erp.query<LnBomTreeRow>(
        `SET NOCOUNT ON;
        DECLARE @MaxLevel INT = 7;
        DECLARE @DataRef DATETIME = DATEADD(DAY, -1, GETDATE());

        WITH Seed AS (
            SELECT DISTINCT i.t_item AS t_mitm
            FROM [erpdb].[dbo].[ttcibd001100] AS i
            WHERE @rawMitm IS NULL AND i.t_item IN (@code, SPACE(9) + @code)

            UNION ALL

            SELECT @rawMitm AS t_mitm
            WHERE @rawMitm IS NOT NULL
        ),
        RecursiveBOM AS (
            SELECT
                b.t_sitm AS t_sitm,
                CAST(CASE LEFT(LTRIM(b.t_sitm),1)
                        WHEN '0' THEN STUFF(LTRIM(b.t_sitm),1,1,'')
                        WHEN 'H' THEN SUBSTRING(LTRIM(b.t_sitm),10,100)
                        ELSE LTRIM(b.t_sitm) END AS VARCHAR(50)) AS sitm_clean,
                b.t_qana AS t_qown,
                b.t_qana AS t_qtot,
                d.t_kitm AS kitm_num,
                1 AS t_hielv,
                CAST(IIF(b.t_pono < 1000, RIGHT('00' + CAST(b.t_pono AS VARCHAR(10)), 3),
                                          CAST(b.t_pono AS VARCHAR(10))) AS VARCHAR(1000)) AS Path_pono
            FROM [erpdb].[dbo].[ttibom010100] AS b
            INNER JOIN Seed AS s ON s.t_mitm = b.t_mitm
            LEFT JOIN [erpdb].[dbo].[ttcibd001100] AS d ON d.t_item = b.t_sitm
            WHERE b.t_exdt > @DataRef

            UNION ALL

            SELECT
                b.t_sitm,
                CAST(CASE LEFT(LTRIM(b.t_sitm),1)
                        WHEN '0' THEN STUFF(LTRIM(b.t_sitm),1,1,'')
                        WHEN 'H' THEN SUBSTRING(LTRIM(b.t_sitm),10,100)
                        ELSE LTRIM(b.t_sitm) END AS VARCHAR(50)),
                b.t_qana,
                b.t_qana * p.t_qtot,
                d.t_kitm,
                p.t_hielv + 1,
                CAST(p.Path_pono + '|' + IIF(b.t_pono < 1000, RIGHT('00' + CAST(b.t_pono AS VARCHAR(10)), 3),
                                                             CAST(b.t_pono AS VARCHAR(10))) AS VARCHAR(1000))
            FROM RecursiveBOM AS p
            INNER JOIN [erpdb].[dbo].[ttibom010100] AS b ON b.t_mitm = p.t_sitm
            INNER JOIN [erpdb].[dbo].[ttcibd001100] AS d ON d.t_item = b.t_sitm
            WHERE p.t_hielv < @MaxLevel
              AND b.t_exdt > @DataRef
              AND NOT ${parentNeverBlow}
              AND (p.kitm_num = 2 OR ${parentBlow})
        )
        SELECT
            t_hielv AS level,
            LTRIM(RTRIM(sitm_clean)) AS code,
            t_qown AS ownQuantity,
            t_qtot AS totalQuantity
        FROM RecursiveBOM
        ORDER BY Path_pono
        OPTION (MAXRECURSION 50);`,
        { code, rawMitm: rawMitm ?? null, ...blowRegardlessParams(blowPrefixes), ...neverBlowBeyondParams(neverBlowPrefixes) },
    );

    return [{ level: 0, code: code.trim(), ownQuantity: 1, totalQuantity: 1 }, ...rows];
}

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
export async function getLnBom(erp: ErpSql, code: string, rawMitm?: string): Promise<LnBomLine[]> {
    const blowPrefixes = loadBlowRegardlessPrefixes();
    const parentBlow = blowRegardlessClause("p.sitm_clean", blowPrefixes.length);
    const selfBlow = blowRegardlessClause("r.sitm_clean", blowPrefixes.length);

    const neverBlowPrefixes = loadNeverBlowBeyondPrefixes();
    const parentNeverBlow = neverBlowBeyondClause("p.sitm_clean", neverBlowPrefixes.length);
    const selfNeverBlow = neverBlowBeyondClause("r.sitm_clean", neverBlowPrefixes.length);

    return erp.query<LnBomRow>(
        `SET NOCOUNT ON;
        DECLARE @MaxLevel INT = 7;
        DECLARE @DataRef DATETIME = DATEADD(DAY, -1, GETDATE());

        WITH Seed AS (
            SELECT DISTINCT i.t_item AS t_mitm
            FROM [erpdb].[dbo].[ttcibd001100] AS i
            WHERE @rawMitm IS NULL AND i.t_item IN (@code, SPACE(9) + @code)

            UNION ALL

            SELECT @rawMitm AS t_mitm
            WHERE @rawMitm IS NOT NULL
        ),
        RecursiveBOM AS (
            SELECT
                CAST(b.t_mitm AS VARCHAR(100)) AS Lv0_mitm,
                b.t_sitm AS t_sitm,
                CAST(CASE LEFT(LTRIM(b.t_sitm),1)
                        WHEN '0' THEN STUFF(LTRIM(b.t_sitm),1,1,'')
                        WHEN 'H' THEN SUBSTRING(LTRIM(b.t_sitm),10,100)
                        ELSE LTRIM(b.t_sitm) END AS VARCHAR(50)) AS sitm_clean,
                b.t_qana AS t_qtot,
                d.t_kitm AS kitm_num,
                1 AS t_hielv
            FROM [erpdb].[dbo].[ttibom010100] AS b
            INNER JOIN Seed AS s ON s.t_mitm = b.t_mitm
            LEFT JOIN [erpdb].[dbo].[ttcibd001100] AS d ON d.t_item = b.t_sitm
            WHERE b.t_exdt > @DataRef

            UNION ALL

            SELECT
                p.Lv0_mitm,
                b.t_sitm,
                CAST(CASE LEFT(LTRIM(b.t_sitm),1)
                        WHEN '0' THEN STUFF(LTRIM(b.t_sitm),1,1,'')
                        WHEN 'H' THEN SUBSTRING(LTRIM(b.t_sitm),10,100)
                        ELSE LTRIM(b.t_sitm) END AS VARCHAR(50)),
                b.t_qana * p.t_qtot,
                d.t_kitm,
                p.t_hielv + 1
            FROM RecursiveBOM AS p
            INNER JOIN [erpdb].[dbo].[ttibom010100] AS b ON b.t_mitm = p.t_sitm
            INNER JOIN [erpdb].[dbo].[ttcibd001100] AS d ON d.t_item = b.t_sitm
            WHERE p.t_hielv < @MaxLevel
              AND b.t_exdt > @DataRef
              AND NOT ${parentNeverBlow}
              AND (p.kitm_num = 2 OR ${parentBlow})
        ),
        Leaves AS (
            -- Same "IsFolha" rule as distinta.sql: a "Pro" (sub-assembly) row, or a row whose
            -- code is in blow_regardless.txt, that still had children below @MaxLevel was
            -- exploded further, so it isn't itself a final BOM line - unless its code is in
            -- never_blow_beyond.txt, which overrides both and always keeps it a leaf.
            SELECT
                r.sitm_clean,
                r.t_qtot,
                CAST(CASE WHEN NOT ${selfNeverBlow} AND (r.kitm_num = 2 OR ${selfBlow}) AND r.t_hielv < @MaxLevel AND EXISTS (
                        SELECT 1
                        FROM [erpdb].[dbo].[ttibom010100] AS x
                        INNER JOIN [erpdb].[dbo].[ttcibd001100] AS xd ON xd.t_item = x.t_sitm
                        WHERE x.t_mitm = r.t_sitm AND x.t_exdt > @DataRef
                    ) THEN 0 ELSE 1 END AS BIT) AS IsFolha
            FROM RecursiveBOM AS r
        )
        SELECT
            LTRIM(RTRIM(sitm_clean)) AS code,
            SUM(t_qtot) AS quantity
        FROM Leaves
        WHERE IsFolha = 1
        GROUP BY sitm_clean
        ORDER BY code
        OPTION (MAXRECURSION 50);`,
        { code, rawMitm: rawMitm ?? null, ...blowRegardlessParams(blowPrefixes), ...neverBlowBeyondParams(neverBlowPrefixes) },
    );
}
