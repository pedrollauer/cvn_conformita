// Mirrors backend/schedulerConfig.ts and backend/interface/queue.ts.
// Kept in sync by hand for now - there's no shared package boundary yet.

export interface WeekendConfig {
    startDay: number; // 0 = Sunday ... 6 = Saturday
    startHour: number;
    endDay: number;
    endHour: number;
}

export interface WeekConfig {
    startHour: number;
    endHour: number;
}

export interface IdleServerConfig {
    activated: boolean;
    maxPack: number;
    intervalMinutes: number;
}

// A daily blackout window (same clock time every day) during which the update cycle won't start
// new work - e.g. a DB index rebuild or backup job.
export interface MaintenanceWindow {
    startHour: number;
    startMinute: number;
    durationMinutes: number;
}

export interface MaintenanceConfig {
    dbIndex: MaintenanceWindow;
    backup: MaintenanceWindow;
}

export interface SchedulerConfig {
    maxPack: number;
    weekend: WeekendConfig;
    week: WeekConfig;
    idleServer: IdleServerConfig;
    maintenance: MaintenanceConfig;
}

// Mirrors backend/schedulerConfig.ts's SchedulerConfigPatch - each section/field is independently
// optional, unlike Partial<SchedulerConfig> which only makes the top-level keys optional.
export interface SchedulerConfigPatch {
    maxPack?: number;
    weekend?: Partial<WeekendConfig>;
    week?: Partial<WeekConfig>;
    idleServer?: Partial<IdleServerConfig>;
    maintenance?: {
        dbIndex?: Partial<MaintenanceWindow>;
        backup?: Partial<MaintenanceWindow>;
    };
}

export interface QueueJob {
    id: number;
    code: string;
    path: string;
}

// Returned instead of a QueueJob by the /api/queue add-flows when the file has already run all
// the way through update+checkin and been approved - queuing it again would be a no-op.
export interface QueueSkipResult {
    skipped: true;
    code: string;
    path: string;
    reason: string;
}

// POST /api/queue/by-pattern's response shape.
export interface QueueFamilyResult {
    queued: QueueJob[];
    skippedCount: number;
}

export interface PartsStatusSummary {
    done: number;
    inQueue: number;
    todo: number;
}

// Parts that pass the occurrence filter but have no project inside the selected HV range -
// previously silently excluded from the pie chart; surfaced separately so that data isn't lost.
export interface OutsideRangeSummary {
    done: number;
    todo: number;
    total: number;
}

export interface ErrorCount {
    code: number;
    label: string;
    count: number;
    weight: number | null;
}

// A product family (the first four numeric digits of a part's code/filename, or "Other" for a
// code that doesn't start with 4 digits) and how many of its files are still outstanding - in
// `todo` (has an active error) and not yet in `done`.
export interface FamilyCount {
    family: string;
    count: number;
}

export interface OccurrenceRange {
    min: number;
    max: number | null; // null = no upper bound
}

export interface ProjectRange {
    min: number;
    max: number;
}

// Mirrors backend/interface/activity.ts's DailyCount.
export interface DailyCount {
    date: string; // YYYY-MM-DD, local day
    count: number;
}

// Mirrors backend/interface/journey_sql.ts's PartRecord/ErrorLabel/PartsDataset - fetched once
// and filtered locally by HV range + occurrence range instead of re-querying per slider tick.
export interface PartRecord {
    code: string;
    projects: number[];
    errors: number[];
    todo: boolean;
    done: boolean;
}

export interface ErrorLabel {
    code: number;
    label: string;
    weight: number | null;
}

export interface PartsDataset {
    parts: PartRecord[];
    errorLabels: ErrorLabel[];
}

// Mirrors backend/runState.ts's CurrentFile.
export interface CurrentFile {
    code: string;
    path: string;
    startedAt: number; // ms epoch
}

// Mirrors backend/hourlyScheduler.ts's NextRunEstimate.
export type NextRunSource = "window" | "idleCheck" | "now";

export interface NextRunEstimate {
    atMs: number;
    source: NextRunSource;
}

// GET /api/scheduler/status.
export interface SchedulerStatus {
    running: boolean;
    currentFile: CurrentFile | null;
    nextRun: NextRunEstimate;
}

// Mirrors backend/interface/distinta_sql.ts's DistintaQueueItem - one row per PDM file the
// backend's distinta sync has ever seen checked in. POST /api/distinta's response shape (the
// full contents of C:\db\distinta.db's `queue` table after that call's sync).
export interface DistintaQueueItem {
    id: number;
    file: string;
    path: string | null;
    checkedInAt: string | null; // ISO timestamp, local vault time - null for rows queued before this field existed
}

// Mirrors backend/app.ts's BomCompareRow - one row per component code found on either side of
// GET /api/distinta/compare?code=..., comparing a part's PDM (SOLIDWORKS as-built) BOM against
// its LN/Infor (ERP) BOM.
export interface BomCompareRow {
    code: string;
    pdmQuantity: number | null;
    lnQuantity: number | null;
    mismatch: boolean;
}

export type HvBomSource = "pdm" | "ln";
export type HvBomView = "flat" | "tree";

// Mirrors backend/app.ts's HvBomLine - one row per component code in GET /api/hv/bom?code=...,
// the flat BOM for an entire HV project's top assembly(ies) from a single source (PDM or LN).
export interface HvBomLine {
    code: string;
    quantity: number;
}

// Mirrors backend/app.ts's HvBomTreeLine - one row per BOM entry (not just leaves), in the order
// the source reports them - `level` is what lets the frontend indent/rebuild the tree structure
// without the backend building a nested object graph.
export interface HvBomTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}

// Mirrors backend/interface/pdm_sql.ts's RunningTask - a PDM Operations tab task that's queued
// or actively running (EndTime IS NULL).
export interface RunningTask {
    taskInstanceId: number;
    taskId: number;
    taskName: string;
    taskStatus: number;
    attempt: number;
    startTime: string | null; // ISO timestamp, null if still queued (not yet picked up by a host)
    docString: string | null;
    host: string | null;
    initiatedBy: string | null;
}
