import type {
    SchedulerConfig,
    SchedulerConfigPatch,
    QueueJob,
    QueueSkipResult,
    QueueFamilyResult,
    ProjectRange,
    PartsDataset,
    DailyCount,
    SchedulerStatus,
    RunningTask,
    DistintaQueueItem,
    BomCompareRow,
    HvBomLine,
    HvBomTreeLine,
    HvBomSource,
    HvDbBomRow,
    HvDbBomTreeRow,
    InflationMethod,
} from "./types";

const API_BASE = "/api";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const method = init?.method ?? "GET";
    console.log(`[api] -> ${method} ${API_BASE}${path}`, init?.body ?? "");
    const response = await fetch(`${API_BASE}${path}`, {
        headers: { "Content-Type": "application/json" },
        ...init,
    });
    if (!response.ok) {
        const body = await response.text();
        console.error(`[api] <- ${method} ${path} FAILED: ${response.status}`, body);
        throw new Error(`${method} ${path} failed: ${response.status} ${body}`);
    }
    const data = (await response.json()) as T;
    console.log(`[api] <- ${method} ${path} ${response.status}`, data);
    return data;
}

export function getSchedulerConfig(): Promise<SchedulerConfig> {
    return request<SchedulerConfig>("/scheduler/config");
}

export function updateSchedulerConfig(patch: SchedulerConfigPatch): Promise<SchedulerConfig> {
    return request<SchedulerConfig>("/scheduler/config", {
        method: "POST",
        body: JSON.stringify(patch),
    });
}

/** Kicks off script 1 (see jobScheduler.ts/hourlyScheduler.ts) outside its normal schedule/idle
 * check. 409s if it's already running. */
export function runSchedulerNow(maxPack?: number): Promise<{ message: string }> {
    return request<{ message: string }>(`/scheduler/run/1${maxPack ? `?maxPack=${maxPack}` : ""}`, {
        method: "POST",
    });
}

export function listQueue(): Promise<QueueJob[]> {
    return request<QueueJob[]>("/queue");
}

/** Returns a QueueSkipResult instead of a QueueJob if the file's already fully processed and
 * approved - queuing it again would be a no-op. */
export function addToQueue(job: { code: string; path: string }): Promise<QueueJob | QueueSkipResult> {
    return request<QueueJob | QueueSkipResult>("/queue", {
        method: "POST",
        body: JSON.stringify(job),
    });
}

/** Looks up `code` in the PDM vault and queues its resolved path - no path needed from the
 * caller. Same already-done skip as addToQueue. */
export function addToQueueByCode(code: string): Promise<QueueJob | QueueSkipResult> {
    return request<QueueJob | QueueSkipResult>("/queue/from-code", {
        method: "POST",
        body: JSON.stringify({ code }),
    });
}

/** Queues every approved file under \CAD\ whose filename matches `pattern` (glob, e.g. "22*") -
 * minus any already fully processed and approved (reported in skippedCount). `hvRange`, when
 * given, further restricts the match to files with an HV project link inside that range - the
 * same range the dashboard's HV slider is currently set to. */
export function addFamilyToQueue(pattern: string, hvRange?: [number, number]): Promise<QueueFamilyResult> {
    return request<QueueFamilyResult>("/queue/by-pattern", {
        method: "POST",
        body: JSON.stringify(hvRange ? { pattern, hvFrom: hvRange[0], hvTo: hvRange[1] } : { pattern }),
    });
}

export function getProjectRange(): Promise<ProjectRange> {
    return request<ProjectRange>("/parts/range");
}

/** Fetched once; the frontend filters it locally by HV range + occurrence range from then on. */
export function getPartsDataset(): Promise<PartsDataset> {
    return request<PartsDataset>("/parts/dataset");
}

/** Daily count of files approved, oldest first, for the trailing `days` days (default 30). */
export function getDailyActivity(days?: number): Promise<DailyCount[]> {
    return request<DailyCount[]>(`/activity/daily${days ? `?days=${days}` : ""}`);
}

/** Raw row count of the `done` table - the dashboard's headline "Done" total. */
export function getDoneTotal(): Promise<{ count: number }> {
    return request<{ count: number }>("/activity/done-total");
}

/** Whether script1 is running right now, and which file it's on - cheap, safe to poll often. */
export function getSchedulerStatus(): Promise<SchedulerStatus> {
    return request<SchedulerStatus>("/scheduler/status");
}

/** Snapshot of the PDM Operations tab queue (tasks queued or actively running). */
export function getRunningPdmTasks(): Promise<RunningTask[]> {
    return request<RunningTask[]>("/pdm/running-tasks");
}

/** Triggers a sync of newly checked-in PDM files into C:\db\distinta.db, then returns that DB's
 * full queue (the Distinta page's data source - an ever-growing local log, not just today's). */
export function getDistinta(): Promise<DistintaQueueItem[]> {
    return request<DistintaQueueItem[]>("/distinta", { method: "POST" });
}

/** Compares `code`'s PDM (SOLIDWORKS as-built) BOM against its LN/Infor (ERP) BOM, one row per
 * component found on either side. `configuration` is optional - backend/app.ts falls back to
 * RunDistinta's own "Default" when omitted. Can take a while - it shells out to
 * PdmThumbnailService.exe. */
export function compareBom(code: string, configuration?: string): Promise<BomCompareRow[]> {
    const configParam = configuration ? `&configuration=${encodeURIComponent(configuration)}` : "";
    return request<BomCompareRow[]>(`/distinta/compare?code=${encodeURIComponent(code)}${configParam}`);
}

/** SOLIDWORKS configurations PDM knows about for `code` (backend/app.ts's RunConfigurations
 * wiring) - the Distinta page's configuration dropdown. Includes PDM's "@" sentinel ("the file's
 * active configuration") alongside real names like "Default". */
export function getDistintaConfigurations(code: string): Promise<string[]> {
    return request<string[]>(`/distinta/configurations?code=${encodeURIComponent(code)}`);
}

/** Every distinct HV project code known, for the HV page's searchable project picker. */
export function getHvList(): Promise<string[]> {
    return request<string[]>("/hv/list");
}

/** Flat BOM for an entire HV project's top assembly/assemblies (e.g. "HV09250"), from a single
 * source - the HV page's data source. */
export function getHvBom(code: string, source: HvBomSource): Promise<HvBomLine[]> {
    return request<HvBomLine[]>(`/hv/bom?code=${encodeURIComponent(code)}&source=${source}&view=flat`);
}

/** Same as getHvBom but every BOM row (not just leaves), in source order with each row's tree
 * `level` - the HV page's tree-view toggle. */
export function getHvBomTree(code: string, source: HvBomSource): Promise<HvBomTreeLine[]> {
    return request<HvBomTreeLine[]>(`/hv/bom?code=${encodeURIComponent(code)}&source=${source}&view=tree`);
}

/** Numeric span of HV project numbers in the precomputed C:\db\hv.db snapshot - sizes the
 * HV-range page's slider. */
export function getHvDbRange(): Promise<ProjectRange> {
    return request<ProjectRange>("/hv/db/range");
}

/** Flat (leaf-only) BOM rows for every HV project whose number falls in [from, to], read from
 * hv.db's precomputed snapshot (PDM or LN) rather than a live per-project PDM/LN query - the
 * HV-range page's default view. `inflation`/`ratePercent` select the price correction applied
 * server-side (inflationAdjustedPrice on each row) - omit `inflation` (or pass "none") to skip it. */
export function getHvDbBom(
    from: number,
    to: number,
    source: HvBomSource,
    inflation?: InflationMethod,
    ratePercent?: number,
): Promise<HvDbBomRow[]> {
    const inflationParam = inflation ? `&inflation=${inflation}` : "";
    const rateParam = ratePercent !== undefined ? `&rate=${ratePercent}` : "";
    return request<HvDbBomRow[]>(`/hv/db/bom?from=${from}&to=${to}&source=${source}${inflationParam}${rateParam}`);
}

/** Same as getHvDbBom but every BOM row (not just leaves) from hv.db's PDM_TREE/LN_TREE tables,
 * in each project's own pre-order with each row's tree `level` - the HV-range page's tree-view
 * toggle. unitPrice includes buildHvDb.ts's rolled-up assembly costs (isComputedCost marks those). */
export function getHvDbBomTree(
    from: number,
    to: number,
    source: HvBomSource,
    inflation?: InflationMethod,
    ratePercent?: number,
): Promise<HvDbBomTreeRow[]> {
    const inflationParam = inflation ? `&inflation=${inflation}` : "";
    const rateParam = ratePercent !== undefined ? `&rate=${ratePercent}` : "";
    return request<HvDbBomTreeRow[]>(
        `/hv/db/bom?from=${from}&to=${to}&source=${source}&view=tree${inflationParam}${rateParam}`,
    );
}

/** Full backlog (up to the last 1000 lines) of everything logged via console.log/console.error
 * on the backend - polled by the /console page rather than streamed, see app.ts's comment on
 * this route for why. */
export function getConsoleSnapshot(): Promise<{ lines: string[] }> {
    return request<{ lines: string[] }>("/console/snapshot");
}
