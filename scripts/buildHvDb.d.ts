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
export declare function run(): Promise<void>;
//# sourceMappingURL=buildHvDb.d.ts.map