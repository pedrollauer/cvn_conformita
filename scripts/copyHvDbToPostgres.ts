import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";

// One-off mirror of C:\db\hv.db's 4 tables into a Postgres database - same table/column names,
// same data, nothing else. Deliberately standalone: doesn't import interface/hv_db.ts or touch
// anything the app itself reads/writes, doesn't create any app wiring, just a point-in-time copy.
//
// Connection comes entirely from the standard libpq environment variables (PGHOST, PGPORT,
// PGDATABASE, PGUSER, PGPASSWORD) that `pg`'s Client reads on its own when constructed with no
// config - never hardcoded here, so the password never ends up in a committed file. Run as:
//   $env:PGHOST = "pdmtask04"; $env:PGPORT = "5432"; $env:PGDATABASE = "postgres"
//   $env:PGUSER = "postgres"; $env:PGPASSWORD = "..."
//   node scripts/copyHvDbToPostgres.js
const SQLITE_PATH = "C:\\db\\hv.db";
const TABLES = ["PDM", "LN", "PDM_TREE", "LN_TREE"] as const;
const BATCH_SIZE = 2000;

const startedAt = Date.now();
function elapsed(): string {
    const totalSeconds = Math.floor((Date.now() - startedAt) / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}m${seconds.toString().padStart(2, "0")}s`;
}

interface SqliteColumn {
    name: string;
    type: string;
    pk: number; // 0 if not part of the primary key, else its 1-based position within it
}

// SQLite's type affinity is a loose hint, not an enforced type, but hv_db.ts only ever declares
// TEXT/REAL/INTEGER - map those to the closest fixed Postgres equivalent and fall back to TEXT for
// anything else rather than guessing.
function pgType(sqliteType: string): string {
    const normalized = sqliteType.trim().toUpperCase();
    if (normalized === "REAL") return "DOUBLE PRECISION";
    if (normalized === "INTEGER") return "BIGINT";
    return "TEXT";
}

function getColumns(sqlite: DatabaseSync, table: string): SqliteColumn[] {
    return sqlite.prepare(`PRAGMA table_info(${table})`).all() as unknown as SqliteColumn[];
}

async function copyTable(sqlite: DatabaseSync, pg: Client, table: string): Promise<void> {
    const columns = getColumns(sqlite, table);
    const pgTableName = table.toLowerCase();
    const columnDefs = columns.map((c) => `${c.name} ${pgType(c.type)}`).join(", ");
    const pkColumns = columns
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
    const pkClause = pkColumns.length > 0 ? `, PRIMARY KEY (${pkColumns.join(", ")})` : "";

    await pg.query(`DROP TABLE IF EXISTS ${pgTableName}`);
    await pg.query(`CREATE TABLE ${pgTableName} (${columnDefs}${pkClause})`);
    console.log(`[${elapsed()}] copyHvDbToPostgres: created table ${pgTableName}`);

    const columnNames = columns.map((c) => c.name);
    const rows = sqlite.prepare(`SELECT ${columnNames.join(", ")} FROM ${table}`).all() as unknown as Record<
        string,
        unknown
    >[];
    console.log(`[${elapsed()}] copyHvDbToPostgres: read ${rows.length} row(s) from ${table}`);

    const insertColumnList = columnNames.join(", ");
    await pg.query("BEGIN");
    try {
        for (let i = 0; i < rows.length; i += BATCH_SIZE) {
            const batch = rows.slice(i, i + BATCH_SIZE);
            const values: unknown[] = [];
            const rowPlaceholders = batch.map((row, rowIndex) => {
                const placeholders = columnNames.map((col, colIndex) => {
                    values.push(row[col]);
                    return `$${rowIndex * columnNames.length + colIndex + 1}`;
                });
                return `(${placeholders.join(", ")})`;
            });
            await pg.query(
                `INSERT INTO ${pgTableName} (${insertColumnList}) VALUES ${rowPlaceholders.join(", ")}`,
                values,
            );
        }
        await pg.query("COMMIT");
    } catch (err) {
        await pg.query("ROLLBACK");
        throw err;
    }
    console.log(`[${elapsed()}] copyHvDbToPostgres: wrote ${rows.length} row(s) into ${pgTableName}`);
}

export async function run(): Promise<void> {
    if (!process.env.PGPASSWORD) {
        throw new Error("PGPASSWORD environment variable is required (see this script's own header comment)");
    }
    const sqlite = new DatabaseSync(SQLITE_PATH, { readOnly: true });
    const pg = new Client();
    await pg.connect();
    console.log(`[${elapsed()}] copyHvDbToPostgres: connected to Postgres`);
    try {
        for (const table of TABLES) {
            await copyTable(sqlite, pg, table);
        }
    } finally {
        sqlite.close();
        await pg.end();
    }
    console.log(`[${elapsed()}] copyHvDbToPostgres: done`);
}

if (require.main === module) {
    run().catch((err) => {
        console.error("copyHvDbToPostgres failed:", err);
        process.exitCode = 1;
    });
}
