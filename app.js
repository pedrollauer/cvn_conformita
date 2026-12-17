"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const consoleLog_1 = require("./consoleLog");
const node_path_1 = __importDefault(require("node:path"));
const node_fs_1 = __importDefault(require("node:fs"));
const express_1 = __importDefault(require("express"));
const compression_1 = __importDefault(require("compression"));
const jobScheduler_1 = require("./jobScheduler");
const schedulerConfig_1 = require("./schedulerConfig");
const hourlyScheduler_1 = require("./hourlyScheduler");
const runState_1 = require("./runState");
const queue_1 = require("./interface/queue");
const updateFlow_1 = require("./interface/updateFlow");
const journey_sql_1 = require("./interface/journey_sql");
const pdm_sql_1 = require("./interface/pdm_sql");
const activity_1 = require("./interface/activity");
const distinta_sql_1 = require("./interface/distinta_sql");
const erp_sql_1 = require("./interface/erp_sql");
const erp_bom_1 = require("./interface/erp_bom");
const pdmBomCli_1 = require("./interface/pdmBomCli");
const hv_db_1 = require("./interface/hv_db");
const inflationIndex_1 = require("./inflationIndex");
const INFLATION_METHODS = ["none", "fixed-rate", "istat-nic", "istat-ppi-metal"];
const SCRIPT_ID = 1;
const PORT = process.env.PORT ?? 3000;
const FRONTEND_DIST = node_path_1.default.join(__dirname, "frontend/dist");
const FILTER_OUT_DISTINTA_PATH = node_path_1.default.join(__dirname, "filter_out_distinta.txt");
const app = (0, express_1.default)();
app.use((0, compression_1.default)({ filter: (req, res) => req.path !== "/api/console/stream" && compression_1.default.filter(req, res) }));
app.use(express_1.default.json());
const api = express_1.default.Router();
// res.json() builds the whole response as one JS string via JSON.stringify before writing it -
// for hv.db's largest project-range tree queries (full HV range, PDM/LN_TREE, 1-3M+ rows) that
// single string can exceed V8's ~512MB max string length and throw "Invalid string length".
// Writing each row's own (small) JSON.stringify to the socket separately avoids ever building
// one oversized string, no matter how many rows there are.
function streamJsonArray(res, rows) {
    res.setHeader("Content-Type", "application/json");
    res.write("[");
    for (let i = 0; i < rows.length; i++) {
        if (i > 0)
            res.write(",");
        res.write(JSON.stringify(rows[i]));
    }
    res.write("]");
    res.end();
}
api.post("/scheduler/run/:id", (req, res) => {
    const id = Number(req.params.id);
    if ((0, jobScheduler_1.isRunning)(id)) {
        res.status(409).json({ error: `Script ${id} is already running` });
        return;
    }
    const maxPack = req.query.maxPack !== undefined ? Number(req.query.maxPack) : undefined;
    (0, jobScheduler_1.runScript)(id, maxPack).catch((err) => {
        console.error(`Script ${id} failed:`, err);
    });
    res.status(202).json({ message: `Script ${id} started` });
});
// GETS THE CURRENTLY RUNNING STATUS
api.get("/scheduler/status", (_req, res) => {
    res.json({ running: (0, jobScheduler_1.isRunning)(SCRIPT_ID), currentFile: (0, runState_1.getCurrentFile)(), nextRun: (0, hourlyScheduler_1.getNextRunEstimate)() });
});
api.get("/scheduler/config", (_req, res) => {
    res.json((0, schedulerConfig_1.getSchedulerConfig)());
});
// Partial update: body may include any subset of { weekend, week, idleServer }.
api.post("/scheduler/config", (req, res) => {
    try {
        const config = (0, schedulerConfig_1.updateSchedulerConfig)(req.body ?? {});
        res.json(config);
    }
    catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
});
// Skips re-queuing a file that's either already sitting in `queue` (a literal duplicate row) or
// has already run all the way through update+checkin and been approved (queuing it again would
// just be a no-op for Scripts.Update that burns a maxPack slot). Returns the reason to report
// back, or null if it's fine to add.
function queueSkipReason(code, path) {
    const queue = new queue_1.QueueSql();
    try {
        if (queue.has(code, path)) {
            return "Already in queue";
        }
    }
    finally {
        queue.close();
    }
    const updateFlow = new updateFlow_1.UpdateFlowSql();
    try {
        if (updateFlow.isFullyDone(code, path)) {
            return "Already fully processed and approved";
        }
    }
    finally {
        updateFlow.close();
    }
    return null;
}
api.get("/queue", (_req, res) => {
    const queue = new queue_1.QueueSql();
    try {
        res.json(queue.all());
    }
    finally {
        queue.close();
    }
});
api.post("/queue", (req, res) => {
    const { code, path } = req.body ?? {};
    if (typeof code !== "string" || !code.trim() || typeof path !== "string" || !path.trim()) {
        res.status(400).json({ error: "Both code and path are required strings" });
        return;
    }
    const trimmedCode = code.trim();
    const trimmedPath = path.trim();
    const skipReason = queueSkipReason(trimmedCode, trimmedPath);
    if (skipReason) {
        res.status(200).json({ skipped: true, code: trimmedCode, path: trimmedPath, reason: skipReason });
        return;
    }
    const queue = new queue_1.QueueSql();
    try {
        res.status(201).json(queue.add(trimmedCode, trimmedPath));
    }
    finally {
        queue.close();
    }
});
// Looks up `code` (an exact filename, e.g. "731110143578.SLDPRT") in the PDM vault and queues
// its resolved path, so script1 (see jobScheduler.ts) can run /update on it without the caller
// having to already know where the file lives in the vault.
api.post("/queue/from-code", async (req, res) => {
    const { code } = req.body ?? {};
    if (typeof code !== "string" || !code.trim()) {
        res.status(400).json({ error: "code is required" });
        return;
    }
    const trimmedCode = code.trim();
    const pdm = new pdm_sql_1.PdmSql();
    let file;
    try {
        file = await pdm.findFileByCode(trimmedCode);
    }
    catch (err) {
        res.status(502).json({ error: `PDM lookup failed: ${err instanceof Error ? err.message : String(err)}` });
        return;
    }
    finally {
        await pdm.close();
    }
    if (!file) {
        res.status(404).json({ error: `No file named "${trimmedCode}" found in the PDM vault` });
        return;
    }
    const skipReason = queueSkipReason(trimmedCode, file.path);
    if (skipReason) {
        res.status(200).json({ skipped: true, code: trimmedCode, path: file.path, reason: skipReason });
        return;
    }
    const queue = new queue_1.QueueSql();
    try {
        res.status(201).json(queue.add(trimmedCode, file.path));
    }
    finally {
        queue.close();
    }
});
// "Add family": `pattern` is a glob (e.g. "22*"); queues every file under the vault's \CAD\
// folder whose filename matches it and whose current PDM status is "Approvato". `hvFrom`/`hvTo`
// are optional - when given, the match is further restricted to files with an HV project link
// (from code_project, the same data the dashboard's HV slider filters by) inside that range,
// so "Add family" queues only what's currently in view on the dashboard rather than every
// approved file PDM finds for the pattern.
api.post("/queue/by-pattern", async (req, res) => {
    const { pattern, hvFrom, hvTo } = req.body ?? {};
    if (typeof pattern !== "string" || !pattern.trim()) {
        res.status(400).json({ error: "pattern is required" });
        return;
    }
    const trimmedPattern = pattern.trim();
    const hasRange = typeof hvFrom === "number" && typeof hvTo === "number";
    const pdm = new pdm_sql_1.PdmSql();
    let files;
    try {
        files = await pdm.findApprovedCadFiles(trimmedPattern);
    }
    catch (err) {
        res.status(502).json({ error: `PDM search failed: ${err instanceof Error ? err.message : String(err)}` });
        return;
    }
    finally {
        await pdm.close();
    }
    if (hasRange) {
        const journey = new journey_sql_1.JourneySql();
        let inRange;
        try {
            inRange = journey.getCodesWithProjectInRange(hvFrom, hvTo);
        }
        finally {
            journey.close();
        }
        files = files.filter((file) => inRange.has(file.filename.toUpperCase()));
    }
    if (files.length === 0) {
        res.status(404).json({
            error: hasRange
                ? `No approved CAD files matched "${trimmedPattern}" within HV${hvFrom}-HV${hvTo}`
                : `No approved CAD files matched "${trimmedPattern}"`,
        });
        return;
    }
    const queue = new queue_1.QueueSql();
    const updateFlow = new updateFlow_1.UpdateFlowSql();
    try {
        // Queue membership is checked against one snapshot rather than once per file - "Add
        // family" can match thousands of files, and a has() query per file would be thousands of
        // round-trips for what's really one question ("which of these are already queued?").
        const alreadyQueued = new Set(queue.all().map((job) => `${job.code}\u0000${job.path}`));
        const eligible = files.filter((file) => !alreadyQueued.has(`${file.filename}\u0000${file.path}`) && !updateFlow.isFullyDone(file.filename, file.path));
        const skippedCount = files.length - eligible.length;
        const jobs = queue.addMany(eligible.map((file) => ({ code: file.filename, path: file.path })));
        res.status(201).json({ queued: jobs, skippedCount });
    }
    finally {
        queue.close();
        updateFlow.close();
    }
});
// Start of `d`'s local calendar day - the sync's fallback window when C:\db\distinta.db has no
// last_run yet, matching the "today" window the old implementation always used.
function startOfLocalDay(d) {
    const copy = new Date(d);
    copy.setHours(0, 0, 0, 0);
    return copy;
}
// Pulls newly checked-in files since the last sync from PDM into C:\db\distinta.db's `queue`
// table, then responds with that table's full contents - the Distinta page reads this local,
// ever-growing cache instead of re-querying PDM (and re-showing the same rows) on every load.
// Was a GET that just forwarded PdmSql.getCheckins() straight to the response; moved to POST
// since this now does real work (a sync + a write) each time it's called.
api.post("/distinta", async (_req, res) => {
    const distinta = new distinta_sql_1.DistintaSql();
    const pdm = new pdm_sql_1.PdmSql();
    try {
        const since = distinta.getLastRun() ?? startOfLocalDay(new Date());
        const until = new Date();
        const checkins = await pdm.getCheckins(since, until);
        distinta.enqueue(checkins.map((c) => ({
            file: c.filename,
            path: c.path,
            checkedInAt: new Date(c.checkedInLocalTime).toISOString(),
        })));
        distinta.setLastRun(until);
        res.json(distinta.all());
    }
    catch (err) {
        res.status(502).json({ error: `Distinta sync failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await pdm.close();
        distinta.close();
    }
});
// ERP (LN) cleans a leading '0' off its own item codes (see erp_bom.ts's sitm_clean CASE) but
// PDM's BOM codes keep it - same leading-zero fallback scripts/syncProjects.ts's lookupProjects
// already relies on to match the two sides' codes.
function stripLeadingZero(code) {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
}
// Code prefixes to drop from the comparison entirely (one per line in filter_out_distinta.txt,
// e.g. "10*" hides every code starting with "10") - for known-noisy codes (standard hardware,
// etc.) that shouldn't show up as mismatches. Re-read on every request so edits to the file take
// effect without restarting the service.
function loadFilterOutPrefixes() {
    let contents;
    try {
        contents = node_fs_1.default.readFileSync(FILTER_OUT_DISTINTA_PATH, "utf8");
    }
    catch {
        return [];
    }
    return contents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => (line.endsWith("*") ? line.slice(0, -1) : line));
}
function isFilteredOut(code, prefixes) {
    const normalized = stripLeadingZero(code);
    return prefixes.some((prefix) => normalized.startsWith(prefix));
}
// Joins the PDM and LN BOM lines for one part by code (falling back to the leading-zero-stripped
// form when a direct match misses), and flags a row red-worthy ("mismatch") whenever a code is
// missing on either side or the quantities don't agree.
function compareBoms(pdmLines, lnLines) {
    const lnByCode = new Map(lnLines.map((line) => [line.code, line.quantity]));
    const consumedLnCodes = new Set();
    const rows = [];
    for (const pdmLine of pdmLines) {
        let lnCode = pdmLine.code;
        let lnQuantity = lnByCode.get(lnCode);
        if (lnQuantity === undefined) {
            const stripped = stripLeadingZero(pdmLine.code);
            if (stripped !== pdmLine.code && lnByCode.has(stripped)) {
                lnCode = stripped;
                lnQuantity = lnByCode.get(stripped);
            }
        }
        if (lnQuantity !== undefined) {
            consumedLnCodes.add(lnCode);
        }
        rows.push({
            code: pdmLine.code,
            pdmQuantity: pdmLine.quantity,
            lnQuantity: lnQuantity ?? null,
            mismatch: lnQuantity === undefined || lnQuantity !== pdmLine.quantity,
        });
    }
    for (const lnLine of lnLines) {
        if (consumedLnCodes.has(lnLine.code)) {
            continue;
        }
        rows.push({ code: lnLine.code, pdmQuantity: null, lnQuantity: lnLine.quantity, mismatch: true });
    }
    rows.sort((a, b) => a.code.localeCompare(b.code));
    return rows;
}
// Compares a part's PDM (SOLIDWORKS, as-built) BOM against its LN/Infor (ERP) BOM, one row per
// component code found on either side - see service/Program.cs's RunDistinta (PDM) and
// distinta.sql (LN, now parameterized in erp_bom.ts) for where each side's data comes from.
// `configuration` is optional (RunDistinta falls back to its own "Default" when omitted) - see
// GET /distinta/configurations for listing what's actually available for a given code.
api.get("/distinta/compare", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
    const configuration = typeof req.query.configuration === "string" ? req.query.configuration.trim() : undefined;
    if (!code) {
        res.status(400).json({ error: "code is required" });
        return;
    }
    const erp = new erp_sql_1.ErpSql();
    try {
        const [lnLines, pdmLines] = await Promise.all([(0, erp_bom_1.getLnBom)(erp, code), (0, pdmBomCli_1.getPdmBom)(code, configuration)]);
        const filterPrefixes = loadFilterOutPrefixes();
        const rows = compareBoms(pdmLines, lnLines).filter((row) => !isFilteredOut(row.code, filterPrefixes));
        res.json(rows);
    }
    catch (err) {
        res.status(502).json({ error: `BOM comparison failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await erp.close();
    }
});
// Lists the SOLIDWORKS configurations PDM knows about for a part code (service/Program.cs's
// RunConfigurations) - the Distinta page's configuration dropdown. Includes PDM's "@" sentinel
// ("the file's active configuration") alongside real names like "Default"; the frontend decides
// how to label/filter that.
api.get("/distinta/configurations", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
    if (!code) {
        res.status(400).json({ error: "code is required" });
        return;
    }
    try {
        const configurations = await (0, pdmBomCli_1.getPdmConfigurations)(code);
        res.json(configurations);
    }
    catch (err) {
        res.status(502).json({ error: `PDM configuration lookup failed: ${err instanceof Error ? err.message : String(err)}` });
    }
});
// LN's standard cost price for a single part code, plus its most recent purchase order line -
// see getItemCost/getLastPurchase for where each comes from. The cost price can be years stale
// for a part that hasn't gone through a cost recalculation since; lastPurchase's orderDate is
// what you'd actually use to inflate/re-price it to today.
api.get("/cost", async (req, res) => {
    const part = typeof req.query.part === "string" ? req.query.part.trim() : "";
    if (!part) {
        res.status(400).json({ error: "part is required" });
        return;
    }
    const erp = new erp_sql_1.ErpSql();
    try {
        const [cost, lastPurchase] = await Promise.all([(0, erp_bom_1.getItemCost)(erp, part), (0, erp_bom_1.getLastPurchase)(erp, part)]);
        if (!cost && !lastPurchase) {
            res.status(404).json({ error: `No cost price or purchase history found in LN for part "${part}"` });
            return;
        }
        res.json({ ...cost, lastPurchase });
    }
    catch (err) {
        res.status(502).json({ error: `LN cost lookup failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await erp.close();
    }
});
// Flat or tree BOM for an entire HV project (e.g. "HV09250"), from a single source rather than a
// PDM-vs-LN comparison - the HV page's data source. A project code isn't itself a PDM file or a
// distinct BOM root - LN's ttipcs025100 links the project to its real top-level item code(s)
// (e.g. "3815806630"), each of whose own BOM (in either PDM or LN) already contains everything
// under it. A project can have more than one such machine (see getProjectTopItems), so: resolve
// all of them via getProjectTopItems, then reuse the exact same per-source BOM paths
// /distinta/compare already uses for a plain part code - once per machine. Flat mode sums
// duplicate codes across machines (order doesn't matter, there's no tree to preserve); tree mode
// just concatenates each machine's own tree in turn (each with its own level-0 root) and keeps
// their internal order, since re-sorting would destroy the hierarchy.
api.get("/hv/bom", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code.trim() : "";
    const source = typeof req.query.source === "string" ? req.query.source.trim().toLowerCase() : "";
    const view = typeof req.query.view === "string" ? req.query.view.trim().toLowerCase() : "flat";
    if (!code) {
        res.status(400).json({ error: "code is required" });
        return;
    }
    if (source !== "pdm" && source !== "ln") {
        res.status(400).json({ error: "source must be 'pdm' or 'ln'" });
        return;
    }
    if (view !== "flat" && view !== "tree") {
        res.status(400).json({ error: "view must be 'flat' or 'tree'" });
        return;
    }
    const erp = new erp_sql_1.ErpSql();
    try {
        const topItems = await (0, erp_bom_1.getProjectTopItems)(erp, code);
        if (topItems.length === 0) {
            res.status(404).json({ error: `No top assembly found in LN for code "${code}"` });
            return;
        }
        const filterPrefixes = loadFilterOutPrefixes();
        if (view === "tree") {
            const treeGroups = source === "ln"
                ? await Promise.all(topItems.map((item) => (0, erp_bom_1.getLnBomTree)(erp, item.code, item.rawMitm)))
                : await Promise.all(topItems.map((item) => (0, pdmBomCli_1.getPdmBomTree)(item.code)));
            const treeRows = treeGroups
                .flat()
                .filter((line) => !isFilteredOut(line.code, filterPrefixes))
                .map((line) => ({
                level: line.level,
                code: line.code,
                ownQuantity: line.ownQuantity,
                totalQuantity: line.totalQuantity,
            }));
            res.json(treeRows);
            return;
        }
        const lineGroups = source === "ln"
            ? await Promise.all(topItems.map((item) => (0, erp_bom_1.getLnBom)(erp, item.code, item.rawMitm)))
            : await Promise.all(topItems.map((item) => (0, pdmBomCli_1.getPdmBom)(item.code)));
        const merged = new Map();
        for (const lines of lineGroups) {
            for (const line of lines) {
                merged.set(line.code, (merged.get(line.code) ?? 0) + line.quantity);
            }
        }
        const rows = [...merged]
            .map(([lineCode, quantity]) => ({ code: lineCode, quantity }))
            .filter((line) => !isFilteredOut(line.code, filterPrefixes))
            .sort((a, b) => a.code.localeCompare(b.code));
        res.json(rows);
    }
    catch (err) {
        const sourceLabel = source === "ln" ? "LN" : "PDM";
        res.status(502).json({ error: `${sourceLabel} BOM lookup failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await erp.close();
    }
});
// Snapshot of the PDM Operations tab queue - tasks that are queued or actively running (EndTime
// IS NULL). Hits the PDM SQL server directly, so it's a real-time read, not cached.
api.get("/pdm/running-tasks", async (_req, res) => {
    const pdm = new pdm_sql_1.PdmSql();
    try {
        res.json(await pdm.getRunningTasks());
    }
    catch (err) {
        res.status(502).json({ error: `PDM query failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await pdm.close();
    }
});
// Every distinct HV project code LN knows about, for the HV page's searchable project picker.
api.get("/hv/list", async (_req, res) => {
    const erp = new erp_sql_1.ErpSql();
    try {
        res.json(await (0, erp_bom_1.listKnownProjectCodes)(erp));
    }
    catch (err) {
        res.status(502).json({ error: `LN project list lookup failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        await erp.close();
    }
});
// Numeric span of HV project numbers in C:\db\hv.db's precomputed snapshot (see
// scripts/buildHvDb.ts) - sizes the HV-range page's slider.
api.get("/hv/db/range", (_req, res) => {
    const hvDb = new hv_db_1.HvDb({ readOnly: true });
    try {
        res.json(hvDb.getProjectRange());
    }
    catch (err) {
        res.status(502).json({ error: `hv.db read failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        hvDb.close();
    }
});
function resolveInflation(price, date, method, ratePercent) {
    // "none" doesn't need a reference date at all (adjustForInflation's "none" branch just
    // returns the price back) - only gate on the date for methods that actually use it, so a row
    // with a price but no date yet (hv.db not rebuilt since lastPurchaseDate was added) still
    // shows its price as-is under "none" instead of going blank.
    if (price === null || (method !== "none" && date === null)) {
        return null;
    }
    return (0, inflationIndex_1.adjustForInflation)(price, date ?? "", {
        method,
        ...(ratePercent !== undefined ? { annualRatePercent: ratePercent } : {}),
    });
}
// Shared by both view modes below: from/to/source/inflation/rate are parsed and validated the
// same way regardless of whether the response ends up flat or tree-shaped.
function parseHvDbBomParams(req) {
    const from = Number(req.query.from);
    const to = Number(req.query.to);
    const source = typeof req.query.source === "string" ? req.query.source.trim().toLowerCase() : "";
    const inflationParam = typeof req.query.inflation === "string" ? req.query.inflation.trim() : "none";
    const rateParam = req.query.rate !== undefined ? Number(req.query.rate) : undefined;
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
        return { ok: false, error: "from and to must be numbers" };
    }
    if (source !== "pdm" && source !== "ln") {
        return { ok: false, error: "source must be 'pdm' or 'ln'" };
    }
    if (!INFLATION_METHODS.includes(inflationParam)) {
        return { ok: false, error: `inflation must be one of: ${INFLATION_METHODS.join(", ")}` };
    }
    if (rateParam !== undefined && !Number.isFinite(rateParam)) {
        return { ok: false, error: "rate must be a number" };
    }
    return { ok: true, from, to, source, inflationMethod: inflationParam, rateParam };
}
// BOM rows for every HV project whose number falls in [from, to], from a single source - reads
// the precomputed C:\db\hv.db snapshot (built by scripts/buildHvDb.ts) instead of live PDM/LN
// queries per project, so a whole range of projects' BOMs comes back in one query. The HV-range
// page's data source. `view` (default "flat") picks the merged leaf-only table (HvDbBomRow,
// PDM/LN) or the full per-project tree (HvDbBomTreeRow, PDM_TREE/LN_TREE, assembly rows included
// - see buildHvDb.ts's rollUpTreeCosts for how those get a cost despite never being purchased
// directly). `inflation` (default "none") picks which correction inflationIndex.ts applies to
// the price column; `rate` is the annual percentage for "fixed-rate" (default 0, i.e. no-op, if
// omitted).
api.get("/hv/db/bom", (req, res) => {
    const view = typeof req.query.view === "string" ? req.query.view.trim().toLowerCase() : "flat";
    if (view !== "flat" && view !== "tree") {
        res.status(400).json({ error: "view must be 'flat' or 'tree'" });
        return;
    }
    const parsed = parseHvDbBomParams(req);
    if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
    }
    const { from, to, source, inflationMethod, rateParam } = parsed;
    const hvDb = new hv_db_1.HvDb({ readOnly: true });
    try {
        const filterPrefixes = loadFilterOutPrefixes();
        if (view === "tree") {
            const treeRows = hvDb
                .getTreeRange(source === "ln" ? "LN_TREE" : "PDM_TREE", from, to)
                .filter((row) => !isFilteredOut(row.code, filterPrefixes))
                .map((row) => ({
                ...row,
                inflationAdjustedPrice: resolveInflation(row.unitPrice, row.lastPurchaseDate, inflationMethod, rateParam),
            }));
            streamJsonArray(res, treeRows);
            return;
        }
        const rows = hvDb
            .getRange(source === "ln" ? "LN" : "PDM", from, to)
            .filter((row) => !isFilteredOut(row.code, filterPrefixes))
            .map((row) => ({
            ...row,
            inflationAdjustedPrice: resolveInflation(row.lastPurchaseUnitPrice, row.lastPurchaseDate, inflationMethod, rateParam),
        }));
        streamJsonArray(res, rows);
    }
    catch (err) {
        res.status(502).json({ error: `hv.db read failed: ${err instanceof Error ? err.message : String(err)}` });
    }
    finally {
        hvDb.close();
    }
});
// The real span of known HV project numbers, so the frontend can size its slider correctly.
api.get("/parts/range", (_req, res) => {
    const journey = new journey_sql_1.JourneySql();
    try {
        res.json(journey.getProjectRange());
    }
    finally {
        journey.close();
    }
});
// One-shot snapshot of every todo/done part with its project links and (for todo) its active
// error codes. The frontend fetches this once and does all HV-range/occurrence filtering locally
// instead of re-querying per slider tick - see frontend/src/pages/PartsView.tsx. "In queue" isn't
// included here since it comes from the separate, much smaller queue DB and isn't scoped by range.
api.get("/parts/dataset", (_req, res) => {
    const journey = new journey_sql_1.JourneySql();
    try {
        res.json(journey.getFullDataset());
    }
    finally {
        journey.close();
    }
});
// Daily throughput (files approved per day) for the dashboard's activity pane - zero-filled so
// quiet days are visible rather than skipped. Defaults to the trailing 30 days.
api.get("/activity/daily", (req, res) => {
    const days = Number(req.query.days) || 30;
    const activity = new activity_1.ActivitySql();
    try {
        res.json(activity.getDailyCounts(days));
    }
    finally {
        activity.close();
    }
});
// Raw total of the `done` table - the dashboard's headline "Done" count, deliberately a flat DB
// row count rather than the distinct-part count the todo/done dataset below would give.
api.get("/activity/done-total", (_req, res) => {
    const activity = new activity_1.ActivitySql();
    try {
        res.json({ count: activity.getTotalCount() });
    }
    finally {
        activity.close();
    }
});
// Live tail of everything logged via console.log/console.error (see consoleLog.ts) - the
// backing store for the /console page's "script console as it's running" view. Sends the
// existing backlog immediately, then streams new lines as they're logged for as long as the
// client stays connected.
api.get("/console/stream", (req, res) => {
    res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
    });
    // send() is called from subscribeConsole's listener - an event-emitter callback, not a
    // middleware Express can catch exceptions from. Writing to a socket the client has already
    // torn down throws there, which previously went uncaught and crashed the whole process.
    const send = (line) => {
        if (res.writableEnded || res.destroyed) {
            return;
        }
        try {
            res.write(`data: ${JSON.stringify(line)}\n\n`);
        }
        catch (err) {
            console.error("[console/stream] write failed, dropping subscriber:", err);
            unsubscribe();
        }
    };
    // Subscribed before replaying the backlog - send() can call unsubscribe() on a failed
    // write, so unsubscribe must already be assigned before send's first call below.
    const unsubscribe = (0, consoleLog_1.subscribeConsole)(send);
    req.on("close", unsubscribe);
    for (const line of (0, consoleLog_1.getConsoleBacklog)()) {
        send(line);
    }
});
// Plain polling fallback for the same backlog - the /console page uses this instead of the SSE
// stream above. A simple finite JSON response sidesteps whatever in this environment (proxy,
// browser, or devtools instrumentation attached to it) was leaving the long-lived SSE connection
// stuck in a perpetual "connecting" state despite the stream itself working fine for any plain
// HTTP client that isn't a browser tab under active automation/inspection.
api.get("/console/snapshot", (_req, res) => {
    res.json({ lines: (0, consoleLog_1.getConsoleBacklog)() });
});
app.use("/api", api);
if (node_fs_1.default.existsSync(FRONTEND_DIST)) {
    app.use(express_1.default.static(FRONTEND_DIST));
    // SPA fallback: any non-API, non-static route serves index.html so client-side routing works.
    app.get(/^(?!\/api).*/, (_req, res) => {
        res.sendFile(node_path_1.default.join(FRONTEND_DIST, "index.html"));
    });
}
else {
    app.get("/", (_req, res) => {
        res.send("conformita backend running (frontend not built — run `npm run build` in frontend/)");
    });
}
// Logs any route exception (captured by consoleLog.ts too, so it shows up in /console) instead
// of letting it disappear into Express's default handler - that's what made the /console
// route's own bug hard to diagnose from outside the server process.
app.use((err, req, res, _next) => {
    console.error(`[app] unhandled error on ${req.method} ${req.originalUrl}:`, err);
    if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
    else {
        res.end();
    }
});
app.listen(PORT, () => {
    console.log(`conformita backend listening on port ${PORT}`);
    (0, hourlyScheduler_1.startHourlyScheduler)();
});
//# sourceMappingURL=app.js.map