import { HvDb, type HvSourceTable, type HvTreeTable } from "../interface/hv_db";
import { computePresentValues, fetchEurRates } from "../interface/presentValue";

const FLAT_TABLES: HvSourceTable[] = ["PDM", "LN"];
const TREE_TABLES: HvTreeTable[] = ["PDM_TREE", "LN_TREE"];

const startedAt = Date.now();
function elapsed(): string {
    const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

/**
 * Backfills present_value_nic/present_value_ppi for every row already in hv.db. Unlike
 * scripts/patchLastPurchasePrices.ts this needs no PDM/LN re-query at all: each row already
 * carries its own effective price/currency/date (a real purchase first, the estimated-cost
 * fallback otherwise, see interface/hv_db.ts's HvDbRow), so this is a pure local
 * read-compute-rewrite pass over each table in turn - the only network call is one live
 * exchange-rate fetch (interface/presentValue.ts's fetchEurRates) up front, reused for every row.
 */
// --table=LN_TREE restricts the run to one table - for re-running just the table(s) that didn't
// finish on a previous pass (e.g. after an out-of-memory crash on the largest one) without
// redoing the others' already-committed, perfectly fine work.
function targetTables(): (HvSourceTable | HvTreeTable)[] | null {
    const arg = process.argv.find((a) => a.startsWith("--table="));
    return arg ? (arg.slice("--table=".length).split(",") as (HvSourceTable | HvTreeTable)[]) : null;
}

export async function run(): Promise<void> {
    const only = targetTables();
    console.log(`[${elapsed()}] patchPresentValues: fetching live EUR exchange rates...`);
    const eurRates = await fetchEurRates();
    console.log(
        `[${elapsed()}] patchPresentValues: got ${Object.keys(eurRates.rates).length} exchange rate(s) as of ${eurRates.date}`,
    );

    const hvDb = new HvDb();
    try {
        for (const table of FLAT_TABLES) {
            if (only && !only.includes(table)) continue;
            const rows = hvDb.getAllRows(table);
            let changed = 0;
            for (const row of rows) {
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
                if (pv.presentValueNic !== null || pv.presentValuePpi !== null) changed++;
            }
            hvDb.replaceAll(table, rows);
            console.log(`[${elapsed()}] patchPresentValues: wrote ${rows.length} row(s) in ${table} (${changed} got a present value)`);
        }
        for (const table of TREE_TABLES) {
            if (only && !only.includes(table)) continue;
            const rows = hvDb.getAllTreeRows(table);
            let changed = 0;
            for (const row of rows) {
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
                if (pv.presentValueNic !== null || pv.presentValuePpi !== null) changed++;
            }
            hvDb.replaceAllTree(table, rows);
            console.log(`[${elapsed()}] patchPresentValues: wrote ${rows.length} row(s) in ${table} (${changed} got a present value)`);
        }
    } finally {
        hvDb.close();
    }
}

if (require.main === module) {
    run().catch((err) => {
        console.error("patchPresentValues failed:", err);
        process.exitCode = 1;
    });
}
