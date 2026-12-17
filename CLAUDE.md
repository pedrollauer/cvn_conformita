# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`conformita` is Cavanna's "conformità" system: it detects and corrects errors/non-conformities in
parts and assemblies managed by SOLIDWORKS PDM (EPDM), and cross-checks PDM's BOMs against the
LN/Infor ERP's BOMs, with a dashboard for monitoring and driving the whole pipeline.

This is a **working system now**, not scaffolding — root is a real Express API server, `frontend/`
is a built React dashboard, and `service/` is a .NET CLI the backend shells out to. Git is
initialized with a GitHub remote (`origin` → `github.com/pedrollauer/cvn_conformita`), on `main`.

The repo has three parts:

- **Root (`/`)** — a Node.js/TypeScript Express API server (`app.ts`) that orchestrates everything:
  talks to the PDM SQL Server, the ERP (LN) SQL Server, several local SQLite DBs, and spawns the
  `.NET` CLI in `service/` for anything that needs live SOLIDWORKS/PDM automation. Serves the built
  frontend as static files too.
- **`frontend/`** — a Vite + React 19 + TypeScript dashboard (ag-grid, recharts) consuming root's
  `/api/*` endpoints. Builds to `frontend/dist`, which `app.ts` serves directly (SPA fallback for
  non-`/api` routes) when present.
- **`service/`** — a Windows-only .NET console app (`PdmThumbnailService`) that does the actual
  SOLIDWORKS/PDM automation via COM interop. **Its own `service/CLAUDE.md` is stale** — it still
  describes the old ASP.NET minimal-API/HTTP design (`UseUrls("http://localhost:5000")`). That
  architecture is gone: `Program.cs` is now a plain CLI (`PdmThumbnailService.exe <update|approve|
  distinta|configs|distinta2> [args]`), invoked as a child process via `spawn()` from
  `scripts/script1.ts` (update/approve) and `interface/pdmBomCli.ts` (distinta/configs/distinta2).
  Re-read/rewrite `service/CLAUDE.md` before doing real work in `service/`.

## Build / run

Root (Node/TypeScript), from the repo root:
```
npm install
npm run build          # tsc --build -> app.js etc.
npm run build:frontend  # builds frontend/dist via Vite
npm run build:all       # both, frontend first
npm start               # build:all + node app.js
node app.js             # run without rebuilding
```
`PORT` env var overrides the default port 3000. `npm test` is still a placeholder that always fails.

Frontend standalone dev server (hot reload, talks to the already-running API):
```
cd frontend
npm install
npm run dev
```

Service (.NET CLI, Windows-only, requires SOLIDWORKS + PDM installed/licensed locally):
```
cd service
dotnet build PdmThumbnailService.csproj
```
Produces `service/bin/Debug/net10.0-windows/PdmThumbnailService.exe`, which the root app shells out
to (`PDM_CLI_PATH` env var overrides the path; `PDM_SERVICE_EXE` overrides it specifically for the
BOM/config lookups in `interface/pdmBomCli.ts`).

## Architecture

### Root Express server (`app.ts`)

Single-file Express app mounting everything under `/api`. Key endpoint groups:
- **Scheduler**: `POST /scheduler/run/:id`, `GET /scheduler/status`, `GET`/`POST /scheduler/config`
  — drives `jobScheduler.ts` (currently one script, id 1 → `scripts/script1.ts`, which runs the
  service CLI's `update` then `approve`).
- **Queue**: `GET`/`POST /queue`, `POST /queue/from-code`, `POST /queue/by-pattern` (the
  dashboard's "add one file" / "add by PDM filename" / "add family" flows) — backed by
  `interface/queue.ts`, with de-dup against `interface/updateFlow.ts`'s `isFullyDone`.
- **Distinta (PDM-vs-ERP BOM compare)**: `POST /distinta` (sync+read the checked-in-files cache),
  `GET /distinta/compare` (PDM BOM vs LN BOM for one code), `GET /distinta/configurations`.
- **HV projects**: `GET /hv/bom` (live, per-project, flat or tree, PDM or LN source), `GET /hv/list`,
  `GET /hv/db/range`, `GET /hv/db/bom` (reads the precomputed `C:\db\hv.db` snapshot instead of
  live PDM/LN calls, supports an inflation-adjusted price column).
- **Cost**: `GET /cost` — LN standard cost + last purchase for one part.
- **PDM ops**: `GET /pdm/running-tasks`.
- **Dashboard data**: `GET /parts/range`, `GET /parts/dataset` (one-shot snapshot the frontend
  filters client-side), `GET /activity/daily`, `GET /activity/done-total`.
- **Console**: `GET /console/stream` (SSE) and `GET /console/snapshot` (polling fallback, what the
  frontend actually uses — the SSE stream had issues under browser dev-tools/proxies).

Large result sets (`/hv/db/bom`) are streamed row-by-row via `streamJsonArray` instead of one
`JSON.stringify` call, to avoid exceeding V8's max string length on multi-million-row HV ranges.

### `interface/` — data access layer

- **`pdm_sql.ts`** (`PdmSql`) — read-only `mssql` connector to the SOLIDWORKS PDM vault DB
  (`_CavannaPDM` / `_CavannaPDM_BR`, selected by `vault: "IT"|"BR"`). Creds from env
  (`PDM_SQL_SERVER`/`_USER`/`_PASSWORD`) or `credentials/creds`. Only SELECT/WITH allowed. Methods:
  `getCheckins`, `getRunningTasks`, `hasRunningTasks`, `findFileByCode`, `findApprovedCadFiles`
  (glob match under `\CAD\`), `getPartAttributesBatch` (Material/ShapeAndMaterial/TOTAL_WEIGHT from
  EPDM data-card variables).
- **`erp_sql.ts`** (`ErpSql`) — read-only `mssql` connector to the LN/Infor ERP DB (`erpdb`). Creds
  from env (`ERP_SQL_*`) or `credentials/erp_creds`. Blocks any data-modifying statement.
- **`erp_bom.ts`** — LN BOM/cost queries built on `ErpSql`: `getItemCost`/`getItemCostBatch`
  (tticpr007100 standard cost), `getLastPurchase`/`getLastPurchaseBatch` (ttdpur401100 last PO
  line), `getLnBom`/`getLnBomTree` (recursive BOM explosion via `ttibom010100`, respecting
  `blow_regardless.txt`/`never_blow_beyond.txt`), `getProjectTopItems`, `listKnownProjectCodes`.
- **`pdmBomCli.ts`** — spawns `PdmThumbnailService.exe distinta|configs|distinta2` and parses its
  stdout: `getPdmBom`, `getPdmBomTree`, `getPdmConfigurations`, `getPdmBomDetailed`.
- **`blowRegardless.ts`** / **`neverBlowBeyond.ts`** — load/apply the code-prefix override lists
  (see "Root-level config/data files" below) used by the LN BOM recursion to decide whether an
  "Acq" item is really a pass-through assembly that must still be exploded, or a true leaf.
- **`hv_db.ts`** (`HvDb`) — owns the precomputed snapshot `C:\db\hv.db` (flat `PDM`/`LN` tables,
  tree `PDM_TREE`/`LN_TREE` tables), rebuilt from scratch by `scripts/buildHvDb.ts`. Enrichment
  columns (price, material, weight, present value) come from LN/PDM at build time, not per request.
- **`presentValue.ts`** — converts a price+currency+date to today's EUR equivalent: fixed legacy
  rates (e.g. ITL) or a live ECB rate via Frankfurter, then inflation-adjusted via `inflationIndex.ts`.
- **`journey_sql.ts`** (`JourneySql`), **`activity.ts`** (`ActivitySql`), **`queue.ts`**
  (`QueueSql`), **`updateFlow.ts`** (`UpdateFlowSql`), **`distinta_sql.ts`** (`DistintaSql`) — all
  read (some read/write) `node:sqlite` access to the **shared** `C:\db\conformita.db` (also written
  by `service/`'s own SQLite layer) or a dedicated local db (`distinta_sql.ts` owns
  `C:\db\distinta.db`). All use a `timeout` (SQLite busy_timeout) since the .NET service writes to
  the same file concurrently.

### Scheduling (`jobScheduler.ts`, `hourlyScheduler.ts`, `schedulerConfig.ts`, `runState.ts`)

- `jobScheduler.ts` — a tiny registry (currently just id `1` → `scripts/script1.ts`) with a
  running-set guard against concurrent runs of the same script.
- `scripts/script1.ts` — spawns the service CLI's `update` then (currently commented out)
  `approve` subcommand, parsing its JSON status lines to drive `runState.ts`'s "what's running now"
  state for the dashboard.
- `hourlyScheduler.ts` — a 1-minute tick loop (`startHourlyScheduler`, called once from `app.ts` on
  boot) deciding whether to auto-run script 1: inside a configured weekend/weeknight window, not
  inside a DB maintenance blackout, and (if "idle server" mode is on) only when PDM itself has no
  running tasks.
- `schedulerConfig.ts` — persists the schedule config to `scheduler-config.txt` (plain
  `key = value` lines, re-read on every call so hand edits apply live, no restart needed).

### Frontend (`frontend/`)

React Router pages, each hitting root's `/api/*`:
- **`PartsView`** — main dashboard: HV-range slider + occurrence filter driving pie/bar charts
  (`PieChartPane`/`BarChartPane`), `FamilyMatrixPane`, daily activity (`DailyActivityPane`), queue
  add tools (`AddQueuePane`), live scheduler status/controls (`LiveStatusPane`, `SchedulerPane`).
  Fetches the whole todo/done dataset once (`PartsDataContext`) and filters client-side.
- **`FamilyFilesView`** — drill-down from `PartsView` into one part "family"'s individual files.
- **`DistintaView`** — the checked-in-files cache (synced from PDM into `distinta.db`), with a
  "Compare" action per row into `DistintaBomView`.
- **`DistintaBomView`** — PDM-vs-LN BOM comparison grid for one code/configuration.
- **`HvView`** — live (uncached) BOM for one HV project, flat or tree, PDM or LN source.
- **`HvRangeView`** — BOM across a whole HV project range from the precomputed `hv.db` snapshot,
  with inflation-adjusted pricing and xlsx export (`utils/exportXlsx.ts`).
- **`ConsoleView`** — polls `/api/console/snapshot` to tail the backend's own console output.

Shared bits: `TreeCodeCell`/`useTreeCollapse` (collapsible tree grids), `HvSlider`, `ThemeToggle`,
`PageHeader`, `ChartSpinner`, `api.ts` (fetch wrapper), `types.ts` (shared API response shapes).

## Data sources

| Store | Owner | Access |
|---|---|---|
| PDM SQL Server (`_CavannaPDM`/`_CavannaPDM_BR`) | SOLIDWORKS PDM | read-only, `interface/pdm_sql.ts` |
| ERP/LN SQL Server (`erpdb`) | Infor LN | read-only, `interface/erp_sql.ts` |
| `C:\db\conformita.db` (SQLite) | **shared** with `service/`'s .NET SQLite layer | read/write, several `interface/*.ts` classes |
| `C:\db\hv.db` (SQLite) | this app only | read/write, `interface/hv_db.ts`; rebuilt by `scripts/buildHvDb.ts` |
| `C:\db\distinta.db` (SQLite) | this app only | read/write, `interface/distinta_sql.ts` |

`C:\db\conformita.db` being shared with the .NET service is the reason several SQLite classes here
open with a busy-timeout rather than assuming exclusive access — a write from `service/` can
transiently lock it. `journey.db` (and its `.bak-*` snapshots in the repo root) is retired; its
tables now live inside `conformita.db`.

## `scripts/` — one-off/maintenance CLIs (run manually via `node scripts/<name>.js` after building)

- **`buildHvDb.ts`** — the main pipeline: rebuilds `hv.db` from scratch for every (or `--project`-
  filtered) HV project — pulls PDM+LN BOMs, LN cost/purchase data, PDM part attributes, rolls up
  assembly-level costs (`hvTreeRollup.ts`), computes present values, writes via `HvDb.replaceAll*`.
- **`patchLastPurchasePrices.ts`** — targeted re-check of `hv.db` rows that came out with no price,
  against a freshly-fixed LN lookup, without re-running the whole `buildHvDb` pass.
- **`patchPresentValues.ts`** — backfills `present_value_nic`/`present_value_ppi` for existing
  `hv.db` rows from their already-stored price/currency/date; no PDM/LN re-query, just one live FX
  rate fetch plus a local recompute pass. Supports `--table=` to redo just one table.
- **`syncProjects.ts`** — explodes every active `HV%` project's LN BOM down to leaf items and
  writes `(code, project)` pairs into `conformita.db`'s `code_project`/`part_usage` tables, which
  `journey_sql.ts` and the "add family" HV-range filter depend on.
- **`copyHvDbToPostgres.ts`** — standalone one-off mirror of `hv.db`'s 4 tables into a Postgres DB
  (connection via standard `PG*` env vars, never hardcoded). Doesn't touch any app wiring.
- **`script1.ts`** — not a maintenance script; this is the scheduler's registered job (see above).

## Root-level config/data files

- **`credentials/creds`** — plaintext PDM SQL Server account/password/server (read-only `pdm.reader`
  account). **Secret — see Security note.**
- **`credentials/erp_creds`** — plaintext ERP/LN SQL Server server/db/user/pass (read-only `ERP_RO`
  account). **Secret — see Security note.**
- **`config/inflationIndices.json`** — monthly ISTAT NIC / PPI-metalmeccanico index tables used by
  `inflationIndex.ts`; hand-updated periodically (no fetch script checked in yet, see its own
  `_readme` field for sourcing).
- **`scheduler-config.txt`** — persisted `schedulerConfig.ts` state (weekday/weekend run windows,
  idle-server mode, nightly maintenance blackout windows). Hand-editable; re-read live.
- **`blow_regardless.txt`** / **`never_blow_beyond.txt`** — one code-prefix per line; override lists
  for the LN recursive BOM explosion (`erp_bom.ts`, `syncProjects.ts`) to force-explode or
  force-stop at specific item families that LN's own Pro/Acq classification gets wrong.
- **`filter_out_distinta.txt`** — code prefixes to drop entirely from `/distinta/compare` and
  `/hv/bom` results (known-noisy standard hardware etc.).
- **`distinta.sql`** — the original hand-written LN recursive-BOM SQL this was ported from; still
  useful as a reference for the recursion's intent, but `erp_bom.ts`/`syncProjects.ts` are the
  live, parameterized versions actually used.
- **`todo.txt.txt`** — informal Portuguese notes-to-self on open questions, not a tracked backlog.
- **`data_raw/`** — ad hoc CSV/TXT exports used to validate queries against known-good data while
  building `interface/*.ts` (e.g. `29-example.csv` for `syncProjects.ts`'s leaf explosion).

## Security note

`credentials/creds` and `credentials/erp_creds` are plaintext secrets (PDM and ERP/LN SQL logins
respectively). Both are already gitignored — confirm `.gitignore` still covers them before adding
new credential files, and never print their contents in logs, commits, or chat output. Both
`interface/pdm_sql.ts` and `interface/erp_sql.ts` prefer env vars (`PDM_SQL_*` / `ERP_SQL_*`) over
the files when both are set, so a real deployment can move to env-var/secret-store config without
code changes.

## Current state / working notes

- This was originally generated by Visual Studio (`conformita.esproj`/`conformita.slnx` wrap the
  root Node project; `service/PdmThumbnailService.slnx` wraps the .NET one) but is now developed
  directly — don't assume VS-specific tooling is required.
- `service/` moved from an ASP.NET minimal-API HTTP service to a plain CLI at some point; its own
  `service/CLAUDE.md` was not updated for that and should be refreshed/re-verified against
  `service/Program.cs` before relying on it.
- `scripts/script1.ts` currently only runs the service CLI's `update` subcommand — the `approve`
  call right after it is commented out in the source, not deleted; check there before assuming
  approvals happen automatically via the scheduler.
- `eslint.config.js` and `tsconfig.json` exist at the root but `frontend/` and `service/` are
  excluded from the root `tsconfig.json` and have their own build configs.
