import { ErpSql } from "./erp_sql";
import { loadBlowRegardlessPrefixes, blowRegardlessParams, blowRegardlessClause } from "./blowRegardless";
import { loadNeverBlowBeyondPrefixes, neverBlowBeyondParams, neverBlowBeyondClause } from "./neverBlowBeyond";

export interface LnBomLine {
    code: string;
    quantity: number;
}

interface LnBomRow {
    code: string;
    quantity: number;
}

interface ProjectTopItemRow {
    t_item: string;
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
export async function getProjectTopItems(erp: ErpSql, projectCode: string): Promise<string[]> {
    const rows = await erp.query<ProjectTopItemRow>(
        `SELECT p.t_item
         FROM [erpdb].[dbo].[ttipcs025100] AS p
         WHERE LTRIM(RTRIM(p.t_cprj)) = @projectCode`,
        { projectCode: projectCode.trim() },
    );
    const trimmedProjectCode = projectCode.trim();
    const items: string[] = [];
    for (const row of rows) {
        const rawItem = row.t_item;
        const withoutPrefix = rawItem.startsWith(trimmedProjectCode) ? rawItem.slice(trimmedProjectCode.length) : rawItem;
        const cleaned = withoutPrefix.trim();
        if (cleaned.startsWith("3")) {
            items.push(cleaned);
        }
    }
    return items;
}

/**
 * Flat (leaf-level) BOM for a single ERP item code - ported from distinta.sql, which hardcoded
 * the item in a @Lista list (@SelectionOption = 1, single-item case only). Same recursive
 * explosion as scripts/syncProjects.ts's fetchLeafProjectPairs, scoped to one code and returning
 * (code, summed quantity) instead of (code, project number).
 *
 * Written as one SELECT ... WITH batch (no temp tables/INSERT/DROP, unlike distinta.sql) so it
 * stays inside ErpSql.query's read-only statement check.
 */
export async function getLnBom(erp: ErpSql, code: string): Promise<LnBomLine[]> {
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
            WHERE i.t_item IN (@code, SPACE(9) + @code)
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
        { code, ...blowRegardlessParams(blowPrefixes), ...neverBlowBeyondParams(neverBlowPrefixes) },
    );
}
