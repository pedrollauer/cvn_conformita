import { DatabaseSync } from "node:sqlite";

const DB_PATH = "C:\\db\\hv.db";

export type HvSourceTable = "PDM" | "LN";
export type HvTreeTable = "PDM_TREE" | "LN_TREE";

export interface HvProjectRange {
    min: number;
    max: number;
}

export interface HvDbRow {
    project: string;
    code: string;
    quantity: number;
    /** LN - most recent purchase order line's unit price for this code, null if never purchased. */
    lastPurchaseUnitPrice: number | null;
    /** LN - currency of lastPurchaseUnitPrice. */
    currency: string | null;
    /** LN - when that purchase order line was placed (ISO 8601) - the reference date an
     * inflation correction (see interface/inflationIndex.ts) adjusts lastPurchaseUnitPrice from. */
    lastPurchaseDate: string | null;
    /** LN - tticpr007100's standard/estimated cost (interface/erp_bom.ts's getItemCostBatch),
     * populated only when lastPurchaseUnitPrice is null - a last-resort fallback for a code
     * that's never actually been through a purchase order (common for cheap bulk-bought standard
     * hardware) but still has a standing cost LN calculates. Deliberately kept in its own column
     * rather than folded into lastPurchaseUnitPrice so a real recorded purchase is never confused
     * with a generic standing estimate - callers that want "whatever price is available" use
     * `lastPurchaseUnitPrice ?? estimatedUnitPrice` and mark the result accordingly. */
    estimatedUnitPrice: number | null;
    /** Currency of estimatedUnitPrice. */
    estimatedCurrency: string | null;
    /** ISO 8601 - LN's tticpr007100.t_ltcp, when that standing estimate was last (re)calculated.
     * Can be years stale (confirmed live) - this is what lets the UI flag that, same spirit as
     * lastPurchaseDate for a real purchase. Null when t_ltcp itself was unset. */
    estimatedCostDate: string | null;
    /** interface/presentValue.ts's computePresentValues - today's EUR-denominated equivalent of
     * whatever price is available (lastPurchaseUnitPrice, falling back to estimatedUnitPrice),
     * corrected for inflation under ISTAT's NIC (consumer prices) index. A non-EUR native price
     * is converted using a live ECB rate (or a fixed legacy rate for currencies like ITL), not a
     * historical one - only the inflation correction itself is date-sensitive. Null whenever
     * computePresentValues' own null cases apply (no price/date, or an unconvertible currency). */
    presentValueNic: number | null;
    /** Same as presentValueNic, under ISTAT's PPI-metalmeccanico (producer prices, metal/
     * machinery sector) index instead. */
    presentValuePpi: number | null;
    /** PDM - EPDM "ShapeAndMaterial" (raw stock shape + material). */
    rawMaterial: string | null;
    /** PDM - EPDM "Material" (material grade/type). */
    material: string | null;
    /** PDM - EPDM "TOTAL_WEIGHT", in kg. */
    totalWeight: number | null;
    /** PDM - the "BOM" layout's own DESCRIZIONE column for this code (RunDistinta2). */
    description: string | null;
}

// One row per BOM entry (not just leaves) - unlike HvDbRow's flat tables, codes can repeat at
// different tree positions within the same project (the same bought hardware reused under
// several sub-assemblies), so `seq` (this row's 0-based position in that project's own
// pre-order tree, the same concatenation-of-each-top-item's-tree order /hv/bom's tree view
// already uses) is the row identity, not (project, code).
export interface HvDbTreeRow {
    project: string;
    seq: number;
    level: number;
    code: string;
    /** Quantity of `code` needed per one unit of its immediate parent. */
    ownQuantity: number;
    /** Quantity of `code` needed across the whole project (ownQuantity multiplied up the chain). */
    totalQuantity: number;
    /** LN - a direct purchase price if this exact code was ever bought, OR, when null and this
     * node has children, the rolled-up cost of one unit (sum of each direct child's own price *
     * its ownQuantity, recursively) computed by scripts/buildHvDb.ts after the raw tree is
     * gathered - see its rollUpTreeCosts. Still null if neither is available (an unpriced leaf,
     * or a node with an unpriced child). */
    unitPrice: number | null;
    /** Currency of unitPrice. */
    currency: string | null;
    /** ISO 8601 - the purchase date unitPrice is as of, when unitPrice is a direct purchase price;
     * the most recent contributing child's date when it's rolled up; null otherwise. */
    lastPurchaseDate: string | null;
    /** true when unitPrice came from rollUpTreeCosts (summing children) rather than a direct LN
     * purchase of this exact code - lets the UI mark it as an estimate. */
    isComputedCost: boolean;
    /** true when isComputedCost is true AND at least one direct child was left out of that sum
     * (itself unpriced, or a currency mismatch with its siblings) - so unitPrice is a lower bound,
     * not this node's full cost. Always false when isComputedCost is false. */
    isPartialCost: boolean;
    /** Same last-resort fallback as HvDbRow's - tticpr007100's standard cost for this exact node's
     * code, populated only when unitPrice (direct purchase or rollUpTreeCosts) is still null.
     * Deliberately excluded from rollUpTreeCosts' own sums - a generic standing estimate for one
     * component shouldn't get blended into a parent's real/rolled-up cost, only shown as this
     * node's own fallback. */
    estimatedUnitPrice: number | null;
    estimatedCurrency: string | null;
    /** Same meaning as HvDbRow's - when this node's own estimatedUnitPrice was last calculated. */
    estimatedCostDate: string | null;
    /** Same meaning as HvDbRow's presentValueNic, applied to this node's own effective price
     * (unitPrice - direct purchase or rollUpTreeCosts - falling back to estimatedUnitPrice). */
    presentValueNic: number | null;
    /** Same meaning as HvDbRow's presentValuePpi. */
    presentValuePpi: number | null;
    rawMaterial: string | null;
    material: string | null;
    totalWeight: number | null;
    description: string | null;
}

const FLAT_TABLES = ["PDM", "LN"] as const;
const TREE_TABLES = ["PDM_TREE", "LN_TREE"] as const;

// node:sqlite returns SQLite's 0/1 INTEGER columns as plain numbers, not booleans - this is the
// row shape straight off the wire (before isComputedCost/isPartialCost get converted), shared by
// every query that selects a full tree row.
type TreeRowRaw = Omit<HvDbTreeRow, "isComputedCost" | "isPartialCost"> & {
    isComputedCost: number;
    isPartialCost: number;
};

function toTreeRow(row: TreeRowRaw): HvDbTreeRow {
    return { ...row, isComputedCost: row.isComputedCost !== 0, isPartialCost: row.isPartialCost !== 0 };
}

/**
 * Owns C:\db\hv.db - the per-HV-project distinta snapshot built by scripts/buildHvDb.ts.
 * PDM and LN are identically-shaped flat tables holding that project's merged leaf-level BOM
 * from each respective source (code + quantity), enriched with attributes that always come from
 * one fixed source regardless of which table the row sits in: lastPurchaseUnitPrice/currency/
 * lastPurchaseDate always from LN (interface/erp_bom.ts's getLastPurchase), rawMaterial/material/
 * totalWeight always from PDM's own EPDM data-card variables (interface/pdm_sql.ts's
 * getPartAttributesBatch). PDM_TREE/LN_TREE are the same enrichment over the *un-flattened* tree
 * (every BOM row, not just leaves) from each source, plus buildHvDb.ts's cost rollup for
 * assembly-level rows that are never themselves purchased.
 */
export class HvDb {
    private readonly db: DatabaseSync;

    /** `readOnly` is for callers that only ever read (e.g. the API server) - it skips the
     * CREATE TABLE statements (which need write access) since by the time anything reads this
     * db, scripts/buildHvDb.ts has already created it, and opens with a busy timeout so a
     * concurrent rebuild's write transaction doesn't surface as "database is locked". */
    constructor(options?: { readOnly?: boolean }) {
        if (options?.readOnly) {
            this.db = new DatabaseSync(DB_PATH, { readOnly: true, timeout: 5000 });
            return;
        }
        this.db = new DatabaseSync(DB_PATH, { timeout: 10000 });
        for (const table of FLAT_TABLES) {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS ${table} (
                    project TEXT NOT NULL,
                    code TEXT NOT NULL,
                    quantity REAL NOT NULL,
                    last_purchase_unit_price REAL,
                    currency TEXT,
                    raw_material TEXT,
                    material TEXT,
                    total_weight REAL,
                    description TEXT,
                    PRIMARY KEY (project, code)
                )
            `);
            // Added after the table already existed in the wild - CREATE TABLE IF NOT EXISTS
            // above is a no-op against an existing file, so an already-built hv.db needs this
            // column bolted on explicitly before replaceAll's INSERT can reference it.
            this.addColumnIfMissing(table, "last_purchase_date", "TEXT");
            this.addColumnIfMissing(table, "estimated_unit_price", "REAL");
            this.addColumnIfMissing(table, "estimated_currency", "TEXT");
            this.addColumnIfMissing(table, "estimated_cost_date", "TEXT");
            this.addColumnIfMissing(table, "present_value_nic", "REAL");
            this.addColumnIfMissing(table, "present_value_ppi", "REAL");
            // PRIMARY KEY (project, code) only covers lookups that already know the project - a
            // bare `WHERE code = ?` (getNullPriceCodes's dedup aside, every patchNullPrices call)
            // can't use that index at all and falls back to a full table scan. Confirmed live:
            // this was the actual bottleneck in scripts/patchLastPurchasePrices.ts, not the tree
            // rollup - tens of thousands of single-code UPDATEs each scanning 700k-980k rows.
            this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_code ON ${table} (code)`);
        }
        for (const table of TREE_TABLES) {
            this.db.exec(`
                CREATE TABLE IF NOT EXISTS ${table} (
                    project TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    level INTEGER NOT NULL,
                    code TEXT NOT NULL,
                    own_quantity REAL NOT NULL,
                    total_quantity REAL NOT NULL,
                    unit_price REAL,
                    currency TEXT,
                    last_purchase_date TEXT,
                    is_computed_cost INTEGER NOT NULL DEFAULT 0,
                    is_partial_cost INTEGER NOT NULL DEFAULT 0,
                    raw_material TEXT,
                    material TEXT,
                    total_weight REAL,
                    description TEXT,
                    PRIMARY KEY (project, seq)
                )
            `);
            // Added after rollUpTreeCosts started allowing partial sums - see its own comment.
            this.addColumnIfMissing(table, "is_partial_cost", "INTEGER NOT NULL DEFAULT 0");
            this.addColumnIfMissing(table, "estimated_unit_price", "REAL");
            this.addColumnIfMissing(table, "estimated_currency", "TEXT");
            this.addColumnIfMissing(table, "estimated_cost_date", "TEXT");
            this.addColumnIfMissing(table, "present_value_nic", "REAL");
            this.addColumnIfMissing(table, "present_value_ppi", "REAL");
            this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_code ON ${table} (code)`);
        }
    }

    private addColumnIfMissing(table: HvSourceTable | HvTreeTable, column: string, sqlType: string): void {
        const exists = (this.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).some(
            (c) => c.name === column,
        );
        if (!exists) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlType}`);
        }
    }

    /** Replaces a table's entire contents in one transaction - this is a from-scratch rebuild on
     * every run, not an incremental sync, so stale (project, code) rows from a project that no
     * longer explodes to a given component don't linger. */
    replaceAll(table: HvSourceTable, rows: HvDbRow[]): void {
        this.db.exec("BEGIN");
        try {
            this.db.exec(`DELETE FROM ${table}`);
            const insert = this.db.prepare(
                `INSERT INTO ${table}
                    (project, code, quantity, last_purchase_unit_price, currency, last_purchase_date, estimated_unit_price, estimated_currency, estimated_cost_date, present_value_nic, present_value_ppi, raw_material, material, total_weight, description)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const row of rows) {
                insert.run(
                    row.project,
                    row.code,
                    row.quantity,
                    row.lastPurchaseUnitPrice,
                    row.currency,
                    row.lastPurchaseDate,
                    row.estimatedUnitPrice,
                    row.estimatedCurrency,
                    row.estimatedCostDate,
                    row.presentValueNic,
                    row.presentValuePpi,
                    row.rawMaterial,
                    row.material,
                    row.totalWeight,
                    row.description,
                );
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }

    /** Same as replaceAll, but scoped to just `projects` (deletes only their existing rows before
     * re-inserting) instead of wiping the whole table - for a targeted re-run of one or a few
     * projects (e.g. scripts/buildHvDb.ts's `--project` flag, after a one-off PDM/LN failure)
     * without discarding every other already-good project's data and re-fetching the whole run. */
    replaceProjects(table: HvSourceTable, projects: string[], rows: HvDbRow[]): void {
        this.db.exec("BEGIN");
        try {
            const placeholders = projects.map(() => "?").join(", ");
            this.db.prepare(`DELETE FROM ${table} WHERE project IN (${placeholders})`).run(...projects);
            const insert = this.db.prepare(
                `INSERT INTO ${table}
                    (project, code, quantity, last_purchase_unit_price, currency, last_purchase_date, estimated_unit_price, estimated_currency, estimated_cost_date, present_value_nic, present_value_ppi, raw_material, material, total_weight, description)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const row of rows) {
                insert.run(
                    row.project,
                    row.code,
                    row.quantity,
                    row.lastPurchaseUnitPrice,
                    row.currency,
                    row.lastPurchaseDate,
                    row.estimatedUnitPrice,
                    row.estimatedCurrency,
                    row.estimatedCostDate,
                    row.presentValueNic,
                    row.presentValuePpi,
                    row.rawMaterial,
                    row.material,
                    row.totalWeight,
                    row.description,
                );
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }

    /** Same replace-the-whole-table-in-one-transaction approach as replaceAll, for PDM_TREE/LN_TREE. */
    replaceAllTree(table: HvTreeTable, rows: HvDbTreeRow[]): void {
        this.db.exec("BEGIN");
        try {
            this.db.exec(`DELETE FROM ${table}`);
            const insert = this.db.prepare(
                `INSERT INTO ${table}
                    (project, seq, level, code, own_quantity, total_quantity, unit_price, currency, last_purchase_date, is_computed_cost, is_partial_cost, estimated_unit_price, estimated_currency, estimated_cost_date, present_value_nic, present_value_ppi, raw_material, material, total_weight, description)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const row of rows) {
                insert.run(
                    row.project,
                    row.seq,
                    row.level,
                    row.code,
                    row.ownQuantity,
                    row.totalQuantity,
                    row.unitPrice,
                    row.currency,
                    row.lastPurchaseDate,
                    row.isComputedCost ? 1 : 0,
                    row.isPartialCost ? 1 : 0,
                    row.estimatedUnitPrice,
                    row.estimatedCurrency,
                    row.estimatedCostDate,
                    row.presentValueNic,
                    row.presentValuePpi,
                    row.rawMaterial,
                    row.material,
                    row.totalWeight,
                    row.description,
                );
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }

    /** Tree counterpart to replaceProjects - scoped to `projects` instead of wiping PDM_TREE/LN_TREE
     * entirely. */
    replaceProjectsTree(table: HvTreeTable, projects: string[], rows: HvDbTreeRow[]): void {
        this.db.exec("BEGIN");
        try {
            const placeholders = projects.map(() => "?").join(", ");
            this.db.prepare(`DELETE FROM ${table} WHERE project IN (${placeholders})`).run(...projects);
            const insert = this.db.prepare(
                `INSERT INTO ${table}
                    (project, seq, level, code, own_quantity, total_quantity, unit_price, currency, last_purchase_date, is_computed_cost, is_partial_cost, estimated_unit_price, estimated_currency, estimated_cost_date, present_value_nic, present_value_ppi, raw_material, material, total_weight, description)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const row of rows) {
                insert.run(
                    row.project,
                    row.seq,
                    row.level,
                    row.code,
                    row.ownQuantity,
                    row.totalQuantity,
                    row.unitPrice,
                    row.currency,
                    row.lastPurchaseDate,
                    row.isComputedCost ? 1 : 0,
                    row.isPartialCost ? 1 : 0,
                    row.estimatedUnitPrice,
                    row.estimatedCurrency,
                    row.estimatedCostDate,
                    row.presentValueNic,
                    row.presentValuePpi,
                    row.rawMaterial,
                    row.material,
                    row.totalWeight,
                    row.description,
                );
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
    }

    /** Numeric span of known HV project numbers across both tables (e.g. {min: 8718, max: 9301})
     * - sizes the HV-range page's slider. Every project code is "HV" + 5 digits + an optional
     * letter suffix for a project variant (e.g. "HV08770A"), so the numeric part is always
     * chars 3-7. */
    getProjectRange(): HvProjectRange {
        const row = this.db
            .prepare(
                `SELECT MIN(n) AS lo, MAX(n) AS hi FROM (
                    SELECT CAST(SUBSTR(project, 3, 5) AS INTEGER) AS n FROM PDM
                    UNION ALL
                    SELECT CAST(SUBSTR(project, 3, 5) AS INTEGER) AS n FROM LN
                )`,
            )
            .get() as unknown as { lo: number | null; hi: number | null };
        return { min: row.lo ?? 0, max: row.hi ?? 0 };
    }

    /** Every row from `table` whose project's numeric part falls inside [from, to] - lets the
     * frontend pull a whole range of projects' BOMs in one query instead of one per project.
     * This is the flat, merged view: buildHvDb.ts already summed each project's full BOM tree
     * down to (project, code, quantity) before writing it here, so there's no hierarchy to
     * preserve - ordered by project then code so a given project's rows stay together. */
    getRange(table: HvSourceTable, from: number, to: number): HvDbRow[] {
        return this.db
            .prepare(
                `SELECT project, code, quantity,
                        last_purchase_unit_price AS lastPurchaseUnitPrice,
                        currency, last_purchase_date AS lastPurchaseDate,
                        estimated_unit_price AS estimatedUnitPrice, estimated_currency AS estimatedCurrency,
                        estimated_cost_date AS estimatedCostDate,
                        present_value_nic AS presentValueNic, present_value_ppi AS presentValuePpi,
                        raw_material AS rawMaterial, material, total_weight AS totalWeight, description
                 FROM ${table}
                 WHERE CAST(SUBSTR(project, 3, 5) AS INTEGER) BETWEEN ? AND ?
                 ORDER BY project, code`,
            )
            .all(from, to) as unknown as HvDbRow[];
    }

    /** Same range filter as getRange, but against PDM_TREE/LN_TREE - every BOM row (not just
     * leaves), ordered by (project, seq) so each project's own pre-order tree (and, within it,
     * each of its top assemblies' own subtrees in turn) comes back intact; re-sorting by code
     * like getRange does would destroy the hierarchy `level` depends on. */
    getTreeRange(table: HvTreeTable, from: number, to: number): HvDbTreeRow[] {
        const rows = this.db
            .prepare(
                `SELECT project, seq, level, code, own_quantity AS ownQuantity, total_quantity AS totalQuantity,
                        unit_price AS unitPrice, currency, last_purchase_date AS lastPurchaseDate,
                        is_computed_cost AS isComputedCost, is_partial_cost AS isPartialCost,
                        estimated_unit_price AS estimatedUnitPrice, estimated_currency AS estimatedCurrency,
                        estimated_cost_date AS estimatedCostDate,
                        present_value_nic AS presentValueNic, present_value_ppi AS presentValuePpi,
                        raw_material AS rawMaterial, material, total_weight AS totalWeight, description
                 FROM ${table}
                 WHERE CAST(SUBSTR(project, 3, 5) AS INTEGER) BETWEEN ? AND ?
                 ORDER BY project, seq`,
            )
            .all(from, to) as unknown as TreeRowRaw[];
        return rows.map(toTreeRow);
    }

    /** Distinct codes in `table` with no recorded purchase price at all - the set
     * scripts/patchLastPurchasePrices.ts re-checks against a freshly-fixed LN lookup without
     * re-running the whole build. */
    getNullPriceCodes(table: HvSourceTable): string[] {
        return (
            this.db.prepare(`SELECT DISTINCT code FROM ${table} WHERE last_purchase_unit_price IS NULL`).all() as unknown as {
                code: string;
            }[]
        ).map((row) => row.code);
    }

    /** Tree counterpart to getNullPriceCodes. */
    getNullPriceCodesTree(table: HvTreeTable): string[] {
        return (
            this.db.prepare(`SELECT DISTINCT code FROM ${table} WHERE unit_price IS NULL`).all() as unknown as {
                code: string;
            }[]
        ).map((row) => row.code);
    }

    /** (project, code) pairs for every row in a flat table matching `codeLikePattern` with no
     * price at all - for code families like "QRCODE%" whose price is project-specific (see
     * interface/erp_bom.ts's getQrCodeCostsBatch), unlike every other code this codebase looks up
     * where the bare code alone is enough. */
    getNullPriceProjectCodesByPattern(table: HvSourceTable, codeLikePattern: string): { project: string; code: string }[] {
        return this.db
            .prepare(
                `SELECT DISTINCT project, code FROM ${table}
                 WHERE code LIKE ? AND last_purchase_unit_price IS NULL AND estimated_unit_price IS NULL`,
            )
            .all(codeLikePattern) as unknown as { project: string; code: string }[];
    }

    /** Tree counterpart to getNullPriceProjectCodesByPattern. */
    getNullPriceProjectCodesByPatternTree(table: HvTreeTable, codeLikePattern: string): { project: string; code: string }[] {
        return this.db
            .prepare(
                `SELECT DISTINCT project, code FROM ${table}
                 WHERE code LIKE ? AND unit_price IS NULL AND estimated_unit_price IS NULL`,
            )
            .all(codeLikePattern) as unknown as { project: string; code: string }[];
    }

    /** Patches last_purchase_unit_price/currency/last_purchase_date (or, when `isEstimate` is set
     * per-entry, estimated_unit_price/estimated_currency/estimated_cost_date instead) for every
     * row in a flat table matching one of `updates`' (project, code) pairs - the project-aware
     * counterpart to patchNullPrices, for code families (QRCODE%) where the same bare code isn't
     * safe to patch across every project it appears in. `updates` is keyed by
     * `${project}\u0000${code}`. Returns how many rows actually changed. */
    patchNullPricesForProjectCode(
        table: HvSourceTable,
        updates: Map<string, { unitPrice: number; currency: string | null; date: string | null; isEstimate: boolean }>,
    ): number {
        let changed = 0;
        this.db.exec("BEGIN");
        try {
            const priceStmt = this.db.prepare(
                `UPDATE ${table} SET last_purchase_unit_price = ?, currency = ?, last_purchase_date = ?
                 WHERE project = ? AND code = ? AND last_purchase_unit_price IS NULL`,
            );
            const estimateStmt = this.db.prepare(
                `UPDATE ${table} SET estimated_unit_price = ?, estimated_currency = ?, estimated_cost_date = ?
                 WHERE project = ? AND code = ? AND estimated_unit_price IS NULL`,
            );
            for (const [key, update] of updates) {
                const parts = key.split("\u0000");
                const project = parts[0]!;
                const code = parts[1]!;
                const info = update.isEstimate
                    ? estimateStmt.run(update.unitPrice, update.currency, update.date, project, code)
                    : priceStmt.run(update.unitPrice, update.currency, update.date, project, code);
                changed += Number(info.changes);
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return changed;
    }

    /** Every distinct project in a tree table, in no particular order - lets a caller (e.g.
     * scripts/reapplyTreeRollup.ts) process one project's rows at a time via getTreeRowsForProject
     * instead of loading every project's tree into memory at once via getAllTreeRows, which for the
     * full ~550-project, 1-3M+ row PDM_TREE/LN_TREE tables can exhaust Node's default heap. */
    getDistinctProjectsTree(table: HvTreeTable): string[] {
        return (this.db.prepare(`SELECT DISTINCT project FROM ${table}`).all() as unknown as { project: string }[]).map(
            (row) => row.project,
        );
    }

    /** Every project in `table` with at least one unpriced node - scripts/patchLastPurchasePrices.ts
     * re-reads each one's full tree, patches any node whose code now resolves, re-runs
     * rollUpTreeCosts over the whole project, and writes it back via replaceProjectsTree. Broader
     * than strictly necessary (a project might have other already-resolved nulls that still won't
     * resolve) but cheap to re-check since it's pure local recompute, no PDM/LN calls. */
    getProjectsWithNullPriceTree(table: HvTreeTable): string[] {
        return (
            this.db.prepare(`SELECT DISTINCT project FROM ${table} WHERE unit_price IS NULL`).all() as unknown as {
                project: string;
            }[]
        ).map((row) => row.project);
    }

    /** All of one project's tree rows, in their original pre-order (by seq) - unlike getTreeRange,
     * matches on the exact project string rather than a numeric range, since a numeric range would
     * also catch other lettered variants of the same project number (e.g. "HV08770A"/"HV08770C"). */
    getTreeRowsForProject(table: HvTreeTable, project: string): HvDbTreeRow[] {
        const rows = this.db
            .prepare(
                `SELECT project, seq, level, code, own_quantity AS ownQuantity, total_quantity AS totalQuantity,
                        unit_price AS unitPrice, currency, last_purchase_date AS lastPurchaseDate,
                        is_computed_cost AS isComputedCost, is_partial_cost AS isPartialCost,
                        estimated_unit_price AS estimatedUnitPrice, estimated_currency AS estimatedCurrency,
                        estimated_cost_date AS estimatedCostDate,
                        present_value_nic AS presentValueNic, present_value_ppi AS presentValuePpi,
                        raw_material AS rawMaterial, material, total_weight AS totalWeight, description
                 FROM ${table}
                 WHERE project = ?
                 ORDER BY seq`,
            )
            .all(project) as unknown as TreeRowRaw[];
        return rows.map(toTreeRow);
    }

    /** Every row in a flat table, unfiltered - unlike getRange, not scoped to a project range.
     * For scripts/patchPresentValues.ts's full-table backfill: present_value_nic/ppi are derived
     * purely from each row's own already-stored price/currency/date, so no PDM/LN re-query is
     * needed, just a read-compute-rewrite pass over everything via replaceAll. */
    getAllRows(table: HvSourceTable): HvDbRow[] {
        return this.db
            .prepare(
                `SELECT project, code, quantity,
                        last_purchase_unit_price AS lastPurchaseUnitPrice,
                        currency, last_purchase_date AS lastPurchaseDate,
                        estimated_unit_price AS estimatedUnitPrice, estimated_currency AS estimatedCurrency,
                        estimated_cost_date AS estimatedCostDate,
                        present_value_nic AS presentValueNic, present_value_ppi AS presentValuePpi,
                        raw_material AS rawMaterial, material, total_weight AS totalWeight, description
                 FROM ${table}
                 ORDER BY project, code`,
            )
            .all() as unknown as HvDbRow[];
    }

    /** Tree counterpart to getAllRows - every row in PDM_TREE/LN_TREE, ordered by (project, seq)
     * to preserve each project's pre-order tree, same as getTreeRange. */
    getAllTreeRows(table: HvTreeTable): HvDbTreeRow[] {
        const rows = this.db
            .prepare(
                `SELECT project, seq, level, code, own_quantity AS ownQuantity, total_quantity AS totalQuantity,
                        unit_price AS unitPrice, currency, last_purchase_date AS lastPurchaseDate,
                        is_computed_cost AS isComputedCost, is_partial_cost AS isPartialCost,
                        estimated_unit_price AS estimatedUnitPrice, estimated_currency AS estimatedCurrency,
                        estimated_cost_date AS estimatedCostDate,
                        present_value_nic AS presentValueNic, present_value_ppi AS presentValuePpi,
                        raw_material AS rawMaterial, material, total_weight AS totalWeight, description
                 FROM ${table}
                 ORDER BY project, seq`,
            )
            .all() as unknown as TreeRowRaw[];
        return rows.map(toTreeRow);
    }

    /** Patches last_purchase_unit_price/currency/last_purchase_date in place for every row in a
     * flat table whose code is a key of `updates` AND still has no price - everything else
     * (quantity, description, material...) is left untouched. `updates` is keyed by the code
     * exactly as stored (not the stripLeadingZero-normalized form getLastPurchaseBatch itself
     * returns - the caller resolves that first, since the same normalized price can apply to
     * several differently-padded stored codes). Returns how many rows actually changed. */
    patchNullPrices(
        table: HvSourceTable,
        updates: Map<string, { unitPrice: number; currency: string | null; lastPurchaseDate: string }>,
    ): number {
        let changed = 0;
        this.db.exec("BEGIN");
        try {
            const stmt = this.db.prepare(
                `UPDATE ${table} SET last_purchase_unit_price = ?, currency = ?, last_purchase_date = ?
                 WHERE code = ? AND last_purchase_unit_price IS NULL`,
            );
            for (const [code, update] of updates) {
                const info = stmt.run(update.unitPrice, update.currency, update.lastPurchaseDate, code);
                changed += Number(info.changes);
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return changed;
    }

    /** Distinct codes in a flat table with no price at all - neither a real purchase nor an
     * already-patched estimated cost - the set scripts/patchLastPurchasePrices.ts re-checks
     * against interface/erp_bom.ts's getItemCostBatch. Narrower than getNullPriceCodes (which
     * would also include codes that already got an estimate from a previous run). */
    getNullCostCodes(table: HvSourceTable): string[] {
        return (
            this.db
                .prepare(
                    `SELECT DISTINCT code FROM ${table} WHERE last_purchase_unit_price IS NULL AND estimated_unit_price IS NULL`,
                )
                .all() as unknown as { code: string }[]
        ).map((row) => row.code);
    }

    /** Tree counterpart to getNullCostCodes. */
    getNullCostCodesTree(table: HvTreeTable): string[] {
        return (
            this.db
                .prepare(`SELECT DISTINCT code FROM ${table} WHERE unit_price IS NULL AND estimated_unit_price IS NULL`)
                .all() as unknown as { code: string }[]
        ).map((row) => row.code);
    }

    /** Patches estimated_unit_price/estimated_currency in place for every row whose code is a key
     * of `updates` AND still has neither a real price nor an estimate - a plain code-keyed UPDATE
     * across the whole table (unlike the tree price patch, this never needs a per-project
     * rollUpTreeCosts re-run: rollUpTreeCosts deliberately never sums estimated costs, only real/
     * rolled-up ones, so patching one node's estimate can't change any other node's value). Works
     * identically for flat (HvSourceTable) and tree (HvTreeTable) tables since both share the same
     * estimated_unit_price/estimated_currency column names. Returns how many rows changed. */
    patchNullEstimates(
        table: HvSourceTable | HvTreeTable,
        updates: Map<string, { estimatedUnitPrice: number; estimatedCurrency: string | null; estimatedCostDate: string | null }>,
    ): number {
        let changed = 0;
        this.db.exec("BEGIN");
        try {
            const priceColumn = TREE_TABLES.includes(table as HvTreeTable) ? "unit_price" : "last_purchase_unit_price";
            const stmt = this.db.prepare(
                `UPDATE ${table} SET estimated_unit_price = ?, estimated_currency = ?, estimated_cost_date = ?
                 WHERE code = ? AND ${priceColumn} IS NULL AND estimated_unit_price IS NULL`,
            );
            for (const [code, update] of updates) {
                const info = stmt.run(update.estimatedUnitPrice, update.estimatedCurrency, update.estimatedCostDate, code);
                changed += Number(info.changes);
            }
            this.db.exec("COMMIT");
        } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
        }
        return changed;
    }

    /** Count-only counterpart to deleteZeroQuantityRows, for a --dry-run preview that doesn't
     * need to materialize every row (getAllRows on a multi-hundred-thousand-row table just to
     * filter and discard almost all of it is needlessly heavy - confirmed live: the tree
     * counterpart of that approach exhausted Node's default heap on LN_TREE's 3M+ rows). */
    countZeroQuantityRows(table: HvSourceTable): number {
        return (this.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE quantity = 0`).get() as unknown as { c: number }).c;
    }

    /** Tree counterpart to countZeroQuantityRows. */
    countZeroQuantityTreeRows(table: HvTreeTable): number {
        return (this.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE total_quantity = 0`).get() as unknown as { c: number })
            .c;
    }

    /** Deletes every row in a flat table whose quantity is exactly 0 - a leaf that's merged-and-
     * summed to zero net usage across its project isn't really consumed, just noise left over
     * from however LN/PDM's BOM explosion produced it. Returns the number of rows removed. */
    deleteZeroQuantityRows(table: HvSourceTable): number {
        const info = this.db.prepare(`DELETE FROM ${table} WHERE quantity = 0`).run();
        return Number(info.changes);
    }

    /** Tree counterpart to deleteZeroQuantityRows - deletes every row whose total_quantity is 0,
     * which (confirmed live) already covers an entire zero-usage subtree in one pass: total_
     * quantity is own_quantity multiplied up every ancestor to the project root, so a 0 anywhere
     * on that path forces every descendant's total_quantity to 0 too. A plain
     * `WHERE own_quantity = 0` would delete only the top of such a subtree and orphan its real
     * (non-zero own_quantity) children - they'd keep their rows but stop being any ancestor's
     * direct child, silently dropping out of every rollup without ever being flagged - so this
     * single-column condition is deliberate, not a simplification of a two-step check. */
    deleteZeroQuantityTreeRows(table: HvTreeTable): number {
        const info = this.db.prepare(`DELETE FROM ${table} WHERE total_quantity = 0`).run();
        return Number(info.changes);
    }

    close(): void {
        this.db.close();
    }
}
