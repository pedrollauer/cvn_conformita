"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.run = run;
const hv_db_1 = require("../interface/hv_db");
const FLAT_TABLES = ["PDM", "LN"];
const TREE_TABLES = ["PDM_TREE", "LN_TREE"];
/**
 * Removes every zero-quantity row from hv.db - a leaf merged-and-summed to 0 net usage in a flat
 * table, or a tree node (and, by extension, its whole subtree - see interface/hv_db.ts's
 * deleteZeroQuantityTreeRows) whose total_quantity is 0, meaning it isn't actually consumed by
 * the project despite appearing in the BOM explosion. Pure local DELETE, no PDM/ERP re-query.
 * `--dry-run` reports the row counts that would be removed from each table without deleting
 * anything.
 */
async function run() {
    const dryRun = process.argv.includes("--dry-run");
    const hvDb = new hv_db_1.HvDb(dryRun ? { readOnly: true } : undefined);
    try {
        for (const table of FLAT_TABLES) {
            if (dryRun) {
                const rows = hvDb.countZeroQuantityRows(table);
                console.log(`removeZeroQuantityItems: ${table} - would delete ${rows} zero-quantity row(s)`);
            }
            else {
                const changed = hvDb.deleteZeroQuantityRows(table);
                console.log(`removeZeroQuantityItems: ${table} - deleted ${changed} zero-quantity row(s)`);
            }
        }
        for (const table of TREE_TABLES) {
            if (dryRun) {
                const rows = hvDb.countZeroQuantityTreeRows(table);
                console.log(`removeZeroQuantityItems: ${table} - would delete ${rows} zero-total-quantity row(s)`);
            }
            else {
                const changed = hvDb.deleteZeroQuantityTreeRows(table);
                console.log(`removeZeroQuantityItems: ${table} - deleted ${changed} zero-total-quantity row(s)`);
            }
        }
    }
    finally {
        hvDb.close();
    }
}
if (require.main === module) {
    run().catch((err) => {
        console.error("removeZeroQuantityItems failed:", err);
        process.exitCode = 1;
    });
}
//# sourceMappingURL=removeZeroQuantityItems.js.map