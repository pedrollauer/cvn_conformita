import { ErpSql } from "./erp_sql";
export interface LnBomLine {
    code: string;
    quantity: number;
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
export declare function getProjectTopItems(erp: ErpSql, projectCode: string): Promise<string[]>;
/**
 * Flat (leaf-level) BOM for a single ERP item code - ported from distinta.sql, which hardcoded
 * the item in a @Lista list (@SelectionOption = 1, single-item case only). Same recursive
 * explosion as scripts/syncProjects.ts's fetchLeafProjectPairs, scoped to one code and returning
 * (code, summed quantity) instead of (code, project number).
 *
 * Written as one SELECT ... WITH batch (no temp tables/INSERT/DROP, unlike distinta.sql) so it
 * stays inside ErpSql.query's read-only statement check.
 */
export declare function getLnBom(erp: ErpSql, code: string): Promise<LnBomLine[]>;
//# sourceMappingURL=erp_bom.d.ts.map