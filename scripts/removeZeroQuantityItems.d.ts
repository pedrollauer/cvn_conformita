/**
 * Removes every zero-quantity row from hv.db - a leaf merged-and-summed to 0 net usage in a flat
 * table, or a tree node (and, by extension, its whole subtree - see interface/hv_db.ts's
 * deleteZeroQuantityTreeRows) whose total_quantity is 0, meaning it isn't actually consumed by
 * the project despite appearing in the BOM explosion. Pure local DELETE, no PDM/ERP re-query.
 * `--dry-run` reports the row counts that would be removed from each table without deleting
 * anything.
 */
export declare function run(): Promise<void>;
//# sourceMappingURL=removeZeroQuantityItems.d.ts.map