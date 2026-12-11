import fs from "node:fs";
import path from "node:path";

const BLOW_REGARDLESS_PATH = path.join(__dirname, "..", "blow_regardless.txt");

/**
 * Code prefixes that must always be exploded further in the LN BOM recursion, regardless of
 * t_kitm (Pro/Acq) - for items LN classifies as "Acq" but that are actually pass-through
 * groupings (e.g. 6050095013/6050095016 hiding 2025061806 below them). There's no reliable
 * ghost/phantom column in ttibom010100/ttcibd001100 to key off automatically - t_cpha looked
 * promising but turned out to be something else (probably a routing/operation phase number,
 * not a ghost flag) and caused regressions - so this is a hand-maintained list instead.
 * One prefix per line in blow_regardless.txt, trailing "*" optional, "#" lines ignored.
 */
export function loadBlowRegardlessPrefixes(): string[] {
    let contents: string;
    try {
        contents = fs.readFileSync(BLOW_REGARDLESS_PATH, "utf8");
    } catch {
        return [];
    }
    return contents
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => (line.endsWith("*") ? line.slice(0, -1) : line));
}

/** Named params ({ blow0: prefix0, blow1: prefix1, ... }) to bind alongside blowRegardlessClause's SQL. */
export function blowRegardlessParams(prefixes: string[]): Record<string, string> {
    const params: Record<string, string> = {};
    prefixes.forEach((prefix, i) => {
        params[`blow${i}`] = prefix;
    });
    return params;
}

/**
 * A "<column> LIKE @blow0 + '%' OR ..." fragment matching any of the prefixes, parameterized
 * against the names blowRegardlessParams() produces for the same prefix list - never
 * string-concatenates prefix values into the query text. "1 = 0" (always false) when there are
 * no prefixes, so callers can safely OR this into an existing condition.
 */
export function blowRegardlessClause(column: string, prefixCount: number): string {
    if (prefixCount === 0) {
        return "1 = 0";
    }
    const clauses = Array.from({ length: prefixCount }, (_, i) => `${column} LIKE @blow${i} + '%'`);
    return `(${clauses.join(" OR ")})`;
}
