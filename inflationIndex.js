"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.adjustForInflation = adjustForInflation;
const node_fs_1 = require("node:fs");
const node_path_1 = require("node:path");
const CONFIG_PATH = (0, node_path_1.join)(__dirname, "config", "inflationIndices.json");
// Cached for CACHE_TTL_MS rather than forever, so the server still never needs a restart for a
// hand-edited config/inflationIndices.json to take effect (these tables only get new months added
// by hand every so often) - but a batch script calling this per row (scripts/buildHvDb.ts,
// scripts/patchPresentValues.ts) doesn't pay a filesystem call on every single one. A stat()-based
// cache (checking mtime every call) was tried first and confirmed live to be just as slow as no
// caching at all - on this machine a single statSync costs ~0.25ms, which adds up to tens of
// minutes across millions of rows just as readFileSync+JSON.parse did.
const CACHE_TTL_MS = 30_000;
let cached = null;
function loadConfig() {
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
        return cached.config;
    }
    try {
        const parsed = JSON.parse((0, node_fs_1.readFileSync)(CONFIG_PATH, "utf8"));
        const config = { istatNic: parsed.istatNic ?? {}, istatPpiMetal: parsed.istatPpiMetal ?? {} };
        cached = { expiresAt: now + CACHE_TTL_MS, config };
        return config;
    }
    catch {
        return { istatNic: {}, istatPpiMetal: {} };
    }
}
function monthKey(iso) {
    return iso.slice(0, 7); // "YYYY-MM"
}
function monthsBetween(a, b) {
    const [ay, am] = a.split("-").map(Number);
    const [by, bm] = b.split("-").map(Number);
    return (by - ay) * 12 + (bm - am);
}
// Keyed by the table object itself (recreated only when loadConfig's TTL cache actually reloads
// the file), so this never goes stale across a reload - memoizes the one lookup that can't
// short-circuit on an exact match: "today's" month essentially never falls inside the table (it's
// always at least one real-world release behind), so every call used to re-scan the whole table
// just to find the same nearest-fallback value as the last million calls did. Confirmed live:
// that scan, not any file I/O, was the actual cost of a millions-of-rows batch run.
const nearestValueCache = new WeakMap();
// Falls back to the closest month actually present in the table (e.g. the table hasn't been
// updated yet with the latest-published month, or the purchase predates the table's start)
// instead of failing outright - an index table only needs to be roughly current, not exhaustive.
function nearestIndexValue(table, month) {
    if (table[month] !== undefined) {
        return table[month];
    }
    let perTableCache = nearestValueCache.get(table);
    if (perTableCache?.has(month)) {
        return perTableCache.get(month);
    }
    let best = null;
    let bestDistance = Infinity;
    for (const key of Object.keys(table)) {
        const distance = Math.abs(monthsBetween(key, month));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = key;
        }
    }
    const result = best !== null ? table[best] : null;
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
function adjustForInflation(price, orderDateIso, options) {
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
//# sourceMappingURL=inflationIndex.js.map