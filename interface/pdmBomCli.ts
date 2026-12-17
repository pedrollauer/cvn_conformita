import { spawn } from "node:child_process";
import path from "node:path";

const SERVICE_DIR = path.join(__dirname, "..", "service");
const DEFAULT_EXE = path.join(SERVICE_DIR, "bin", "Debug", "net10.0-windows", "PdmThumbnailService.exe");

/**
 * Extracts the lines between a "===...= <startMarker> ===...=" and a "===...= <endMarker> ===...="
 * banner line (service/Program.cs prints both this way) and returns everything strictly between
 * them. `output.indexOf(endMarker)` alone points at the END marker's own text, not the start of
 * its line - slicing straight to that index also grabs that line's "===...= " prefix as a
 * trailing, newline-less fragment, which then needs the nearest preceding newline subtracted out
 * first. Parsers that require >= N tokens per line (BOM/tree) happened to filter that fragment out
 * by accident; parseConfigurationsOutput didn't, which is how this got caught.
 */
function extractBlockLines(output: string, startMarker: string, endMarker: string, errorContext: string): string[] {
    const startIdx = output.indexOf(startMarker);
    const rawEndIdx = output.indexOf(endMarker);
    if (startIdx === -1 || rawEndIdx === -1 || rawEndIdx < startIdx) {
        throw new Error(`Unexpected PDM output for ${errorContext}:\n${output}`);
    }
    const lastNewlineBeforeEnd = output.lastIndexOf("\n", rawEndIdx);
    const endIdx = lastNewlineBeforeEnd === -1 || lastNewlineBeforeEnd < startIdx ? rawEndIdx : lastNewlineBeforeEnd;
    return output.slice(startIdx, endIdx).split(/\r?\n/).slice(1);
}

export interface PdmBomLine {
    code: string;
    quantity: number;
}

// One row per BOM entry (not just leaves), in the same pre-order the SOLIDWORKS BOM tree reports
// them - `level` is what lets a consumer re-derive the tree structure/indentation without the
// backend building a nested object graph.
export interface PdmBomTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}

/**
 * Runs `PdmThumbnailService.exe distinta <code> [flat <configuration>]` (service/Program.cs's
 * RunDistinta - prints the SOLIDWORKS PDM "BOM" layout's computed, as-built BOM to stdout between
 * "BOM START"/"BOM END" markers) and parses it into (code, summed quantity) lines. `configuration`
 * defaults to RunDistinta's own default ("Default") when omitted - see getPdmConfigurations for
 * listing what's actually available for a given code. Requires SOLIDWORKS + PDM to be
 * installed/licensed on this machine, same as the rest of service/.
 */
export function getPdmBom(code: string, configuration?: string): Promise<PdmBomLine[]> {
    const exe = process.env.PDM_SERVICE_EXE ?? DEFAULT_EXE;
    const args = configuration ? ["distinta", code, "flat", configuration] : ["distinta", code];
    return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { cwd: SERVICE_DIR });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (exitCode) => {
            if (exitCode !== 0) {
                reject(new Error(`PdmThumbnailService.exe distinta ${code} exited with code ${exitCode}: ${stderr || stdout}`));
                return;
            }
            try {
                resolve(parseBomOutput(stdout, code));
            } catch (err) {
                reject(err);
            }
        });
    });
}

/**
 * Runs `PdmThumbnailService.exe distinta <code> tree [configuration]` (service/Program.cs's
 * RunDistinta in tree mode - prints every BOM row, not just leaves, as
 * "{level} {ownQty} {totalQty} {code}") and parses it into the full tree, root included (unlike
 * getPdmBom's flat/leaf output, the root belongs in a tree view). Requires SOLIDWORKS + PDM, same
 * as getPdmBom.
 */
export function getPdmBomTree(code: string, configuration?: string): Promise<PdmBomTreeLine[]> {
    const exe = process.env.PDM_SERVICE_EXE ?? DEFAULT_EXE;
    const args = configuration ? ["distinta", code, "tree", configuration] : ["distinta", code, "tree"];
    return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { cwd: SERVICE_DIR });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (exitCode) => {
            if (exitCode !== 0) {
                reject(
                    new Error(`PdmThumbnailService.exe distinta ${code} tree exited with code ${exitCode}: ${stderr || stdout}`),
                );
                return;
            }
            try {
                resolve(parseBomTreeOutput(stdout, code));
            } catch (err) {
                reject(err);
            }
        });
    });
}

/**
 * Runs `PdmThumbnailService.exe configs <code>` (service/Program.cs's RunConfigurations - prints
 * every SOLIDWORKS configuration PDM knows about for `code` between "CONFIGS START"/"CONFIGS END"
 * markers) and parses it into a plain list, in whatever order PDM's own EdmStrLst5 reports them.
 * Includes PDM's "@" sentinel (meaning "the file's active configuration") alongside real
 * configuration names like "Default" - callers decide how to label/filter that.
 */
export function getPdmConfigurations(code: string): Promise<string[]> {
    const exe = process.env.PDM_SERVICE_EXE ?? DEFAULT_EXE;
    return new Promise((resolve, reject) => {
        const child = spawn(exe, ["configs", code], { cwd: SERVICE_DIR });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (exitCode) => {
            if (exitCode !== 0) {
                reject(new Error(`PdmThumbnailService.exe configs ${code} exited with code ${exitCode}: ${stderr || stdout}`));
                return;
            }
            try {
                resolve(parseConfigurationsOutput(stdout, code));
            } catch (err) {
                reject(err);
            }
        });
    });
}

function parseConfigurationsOutput(output: string, code: string): string[] {
    return extractBlockLines(output, "CONFIGS START", "CONFIGS END", `configurations for ${code}`)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

function parseBomTreeOutput(output: string, code: string): PdmBomTreeLine[] {
    const lines = extractBlockLines(output, "BOM START", "BOM END", `BOM tree for ${code}`);

    const result: PdmBomTreeLine[] = [];
    for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 4) {
            continue;
        }
        // Level/ownQty/totalQty are always exactly the first 3 tokens (RunDistinta's TreeBom puts
        // the code last specifically so it can contain a space, e.g. "VUOTO 1", without ambiguity).
        const level = Number(parts[0]);
        const ownQuantity = Number(parts[1]);
        const totalQuantity = Number(parts[2]);
        const rowCode = parts.slice(3).join(" ");
        if (Number.isNaN(level) || Number.isNaN(ownQuantity) || Number.isNaN(totalQuantity)) {
            continue;
        }
        result.push({ level, code: rowCode, ownQuantity, totalQuantity });
    }
    return result;
}

function parseBomOutput(output: string, code: string): PdmBomLine[] {
    const lines = extractBlockLines(output, "BOM START", "BOM END", `BOM for ${code}`);

    const sums = new Map<string, number>();
    let sawFirstRow = false;
    for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 2) {
            continue;
        }
        // Quantity is always the last token; everything before it is the code - usually one
        // token ("290074216187"), but PDM numbers empty/unlinked BOM slots as two ("VUOTO 1",
        // "VUOTO 2", ...) to tell them apart, so the code can't be assumed to be a single token.
        const rawQty = parts[parts.length - 1]!;
        const rawCode = parts.slice(0, -1).join(" ");
        const qty = Number(rawQty);
        if (Number.isNaN(qty)) {
            continue;
        }

        // PDM's BOM always lists the queried assembly itself as its first row (quantity 1) -
        // distinta.sql's LN side never includes the top-level item among its own components, so
        // drop it here to compare like for like.
        if (!sawFirstRow) {
            sawFirstRow = true;
            if (rawCode.toUpperCase() === code.toUpperCase()) {
                continue;
            }
        }

        // "VUOTO" = an empty/unlinked BOM row in PDM (a BOM position with no item assigned) -
        // kept rather than dropped: it's exactly the kind of PDM-only line the compare table
        // should flag red, since LN can never have a "VUOTO" code of its own.
        sums.set(rawCode, (sums.get(rawCode) ?? 0) + qty);
    }
    return [...sums].map(([bomCode, quantity]) => ({ code: bomCode, quantity }));
}

// One BOM leaf line, same as PdmBomLine but with everything the "BOM" layout's other columns
// expose (service/Program.cs's RunDistinta2) - description, revision, surface/thermal treatment,
// material code, row dimension, and PDM's own total weight/cost for that line.
export interface PdmBomDetailLine {
    code: string;
    quantity: number;
    description: string;
    revision: string;
    surfaceTreatment: string;
    thermalTreatment: string;
    materialCode: string;
    /** Raw text, unit included (e.g. "0.943 mq", "220 mm") - mixes area/length/diameter depending
     * on the part's shape, so left unparsed rather than forced into one numeric unit. */
    rowDimension: string;
    /** Parsed out of e.g. "24.155 Kg" - null if the column came back blank. */
    totalWeight: number | null;
    /** Parsed out of e.g. "135,7413" (comma decimal, Italian) - null if the column came back blank. */
    cost: number | null;
}

/**
 * Runs `PdmThumbnailService.exe distinta2 <code> [configuration]` (service/Program.cs's
 * RunDistinta2) and parses its pipe-delimited "BOM START"/"BOM END" output - see RunDistinta2's
 * doc comment for the column layout this is tied to. Same code-level aggregation as
 * parseBomOutput (a part can occur as a leaf under more than one branch; quantities from every
 * occurrence are summed into one line), but descriptive fields are per-code invariants so the
 * first occurrence's values are kept rather than merged.
 */
function parseDistinta2Output(output: string, code: string): PdmBomDetailLine[] {
    const lines = extractBlockLines(output, "BOM START", "BOM END", `detailed BOM for ${code}`);

    const byCode = new Map<string, PdmBomDetailLine>();
    let sawFirstRow = false;
    for (const line of lines) {
        const parts = line.split("|");
        if (parts.length < 10) {
            continue;
        }
        const [rawCode, rawQty, description, revision, surfaceTreatment, thermalTreatment, materialCode, rowDimension, totalWeight, cost] =
            parts as string[];

        // Same defensive drop as parseBomOutput, in case a trivial (childless) assembly ends up
        // listing itself as its own only/leaf row.
        if (!sawFirstRow) {
            sawFirstRow = true;
            if (rawCode!.toUpperCase() === code.toUpperCase()) {
                continue;
            }
        }

        const quantity = Number(rawQty);
        if (Number.isNaN(quantity)) {
            continue;
        }

        const existing = byCode.get(rawCode!);
        if (existing) {
            existing.quantity += quantity;
            continue;
        }

        byCode.set(rawCode!, {
            code: rawCode!,
            quantity,
            description: description ?? "",
            revision: revision ?? "",
            surfaceTreatment: surfaceTreatment ?? "",
            thermalTreatment: thermalTreatment ?? "",
            materialCode: materialCode ?? "",
            rowDimension: rowDimension ?? "",
            totalWeight: parseWeightOrCost(totalWeight ?? ""),
            cost: parseWeightOrCost(cost ?? ""),
        });
    }
    return [...byCode.values()];
}

/** TOTAL_WEIGHT comes back period-decimal with a unit suffix ("24.155 Kg"); COST comes back
 * comma-decimal, Italian-style ("135,7413") - plain parseFloat silently truncates the latter at
 * its first comma (parseFloat("135,7413") === 135), so the comma is swapped for a period first. */
function parseWeightOrCost(raw: string): number | null {
    const trimmed = raw.trim();
    if (!trimmed) {
        return null;
    }
    const match = /-?\d+([.,]\d+)?/.exec(trimmed);
    if (!match) {
        return null;
    }
    return Number(match[0].replace(",", "."));
}

/**
 * Flat BOM for a single ERP item code, same as getPdmBom but pulling every column the "BOM"
 * layout exposes instead of just code/quantity - see PdmBomDetailLine. Requires SOLIDWORKS + PDM,
 * same as getPdmBom.
 */
export function getPdmBomDetailed(code: string, configuration?: string): Promise<PdmBomDetailLine[]> {
    const exe = process.env.PDM_SERVICE_EXE ?? DEFAULT_EXE;
    const args = configuration ? ["distinta2", code, configuration] : ["distinta2", code];
    return new Promise((resolve, reject) => {
        const child = spawn(exe, args, { cwd: SERVICE_DIR });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk));
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk));
        child.on("error", reject);
        child.on("close", (exitCode) => {
            if (exitCode !== 0) {
                reject(
                    new Error(`PdmThumbnailService.exe distinta2 ${code} exited with code ${exitCode}: ${stderr || stdout}`),
                );
                return;
            }
            try {
                resolve(parseDistinta2Output(stdout, code));
            } catch (err) {
                reject(err);
            }
        });
    });
}
