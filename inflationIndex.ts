import { readFileSync } from "node:fs";
import { join } from "node:path";

export type InflationMethod = "none" | "fixed-rate" | "istat-nic" | "istat-ppi-metal";

export interface InflationOptions {
    method: InflationMethod;
    /** Only used by "fixed-rate" - annual percentage, e.g. 3 for 3%/year, compounded over the
     * time between the purchase order's date and today. */
    annualRatePercent?: number;
}

type MonthlyIndexTable = Record<string, number>;

interface InflationIndexConfig {
    istatNic: MonthlyIndexTable;
    istatPpiMetal: MonthlyIndexTable;
}

const CONFIG_PATH = join(__dirname, "config", "inflationIndices.json");

// Cached for CACHE_TTL_MS rather than forever, so the server still never needs a restart for a
// hand-edited config/inflationIndices.json to take effect (these tables only get new months added
// by hand every so often) - but a batch script calling this per row (scripts/buildHvDb.ts,
// scripts/patchPresentValues.ts) doesn't pay a filesystem call on every single one. A stat()-based
// cache (checking mtime every call) was tried first and confirmed live to be just as slow as no
// caching at all - on this machine a single statSync costs ~0.25ms, which adds up to tens of
// minutes across millions of rows just as readFileSync+JSON.parse did.
const CACHE_TTL_MS = 30_000;
let cached: { expiresAt: number; config: InflationIndexConfig } | null = null;

function loadConfig(): InflationIndexConfig {
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
        return cached.config;
    }
    try {
        const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
        const config = { istatNic: parsed.istatNic ?? {}, istatPpiMetal: parsed.istatPpiMetal ?? {} };
        cached = { expiresAt: now + CACHE_TTL_MS, config };
        return config;
    } catch {
        return { istatNic: {}, istatPpiMetal: {} };
    }
}

function monthKey(iso: string): string {
    return iso.slice(0, 7); // "YYYY-MM"
}

function monthsBetween(a: string, b: string): number {
    const [ay, am] = a.split("-").map(Number) as [number, number];
    const [by, bm] = b.split("-").map(Number) as [number, number];
    return (by - ay) * 12 + (bm - am);
}

// Keyed by the table object itself (recreated only when loadConfig's TTL cache actually reloads
// the file), so this never goes stale across a reload - memoizes the one lookup that can't
// short-circuit on an exact match: "today's" month essentially never falls inside the table (it's
// always at least one real-world release behind), so every call used to re-scan the whole table
// just to find the same nearest-fallback value as the last million calls did. Confirmed live:
// that scan, not any file I/O, was the actual cost of a millions-of-rows batch run.
const nearestValueCache = new WeakMap<MonthlyIndexTable, Map<string, number | null>>();

// Falls back to the closest month actually present in the table (e.g. the table hasn't been
// updated yet with the latest-published month, or the purchase predates the table's start)
// instead of failing outright - an index table only needs to be roughly current, not exhaustive.
function nearestIndexValue(table: MonthlyIndexTable, month: string): number | null {
    if (table[month] !== undefined) {
        return table[month];
    }
    let perTableCache = nearestValueCache.get(table);
    if (perTableCache?.has(month)) {
        return perTableCache.get(month)!;
    }
    let best: string | null = null;
    let bestDistance = Infinity;
    for (const key of Object.keys(table)) {
        const distance = Math.abs(monthsBetween(key, month));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = key;
        }
    }
    const result = best !== null ? table[best]! : null;
    if (!perTableCache) {
        perTableCache = new Map();
        nearestValueCache.set(table, perTableCache);
    }
    perTableCache.set(month, result);
    return result;
}

/**
 * Scales `price` (as of `orderDateIso`) to today's equivalent value under `options.method`.
 * Returns null when the method needs index data a row doesn't have (an empty/incomplete table
 * for the chosen method) - callers should show that as "no correction available", not silently
 * fall back to the unadjusted price, since that would look like a real (zero-inflation) answer.
 */
export function adjustForInflation(price: number, orderDateIso: string, options: InflationOptions): number | null {
    if (options.method === "none") {
        return price;
    }

    if (options.method === "fixed-rate") {
        const ratePercent = options.annualRatePercent ?? 0;
        const years = (Date.now() - new Date(orderDateIso).getTime()) / (365.25 * 24 * 60 * 60 * 1000);
        return price * Math.pow(1 + ratePercent / 100, years);
    }

    const config = loadConfig();
    const table = options.method === "istat-nic" ? config.istatNic : config.istatPpiMetal;
    const thenValue = nearestIndexValue(table, monthKey(orderDateIso));
    const nowValue = nearestIndexValue(table, monthKey(new Date().toISOString()));
    if (thenValue === null || nowValue === null) {
        return null;
    }
    return price * (nowValue / thenValue);
}
