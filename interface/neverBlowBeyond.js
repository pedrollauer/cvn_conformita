"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.loadNeverBlowBeyondPrefixes = loadNeverBlowBeyondPrefixes;
exports.neverBlowBeyondParams = neverBlowBeyondParams;
exports.neverBlowBeyondClause = neverBlowBeyondClause;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const NEVER_BLOW_BEYOND_PATH = node_path_1.default.join(__dirname, "..", "never_blow_beyond.txt");
/**
 * Code prefixes that must NEVER be exploded further in the LN BOM recursion, overriding both
 * t_kitm ("Pro") and blow_regardless.txt - for items that are technically "Pro"/blow-regardless
 * but whose own sub-structure (raw material consumption, a single filtered-out replacement
 * leaf, etc.) shouldn't stand in for the item itself in the comparison (e.g. 73* - semi-finished
 * parts machined from one raw-material "child" that isn't real BOM content).
 * One prefix per line in never_blow_beyond.txt, trailing "*" optional, "#" lines ignored.
 */
function loadNeverBlowBeyondPrefixes() {
    let contents;
    try {
        contents = node_fs_1.default.readFileSync(NEVER_BLOW_BEYOND_PATH, "utf8");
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
/** Named params ({ never0: prefix0, never1: prefix1, ... }) to bind alongside neverBlowBeyondClause's SQL. */
function neverBlowBeyondParams(prefixes) {
    const params = {};
    prefixes.forEach((prefix, i) => {
        params[`never${i}`] = prefix;
    });
    return params;
}
/**
 * A "<column> LIKE @never0 + '%' OR ..." fragment matching any of the prefixes, parameterized
 * against the names neverBlowBeyondParams() produces for the same prefix list. Callers wrap this
 * in NOT (...) to override kitm_num/blow_regardless. "1 = 0" (always false, so NOT (...) is
 * always true and has no effect) when there are no prefixes.
 */
function neverBlowBeyondClause(column, prefixCount) {
    if (prefixCount === 0) {
        return "1 = 0";
    }
    const clauses = Array.from({ length: prefixCount }, (_, i) => `${column} LIKE @never${i} + '%'`);
    return `(${clauses.join(" OR ")})`;
}
//# sourceMappingURL=neverBlowBeyond.js.map