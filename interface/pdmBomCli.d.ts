export interface PdmBomLine {
    code: string;
    quantity: number;
}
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
export declare function getPdmBom(code: string, configuration?: string): Promise<PdmBomLine[]>;
/**
 * Runs `PdmThumbnailService.exe distinta <code> tree [configuration]` (service/Program.cs's
 * RunDistinta in tree mode - prints every BOM row, not just leaves, as
 * "{level} {ownQty} {totalQty} {code}") and parses it into the full tree, root included (unlike
 * getPdmBom's flat/leaf output, the root belongs in a tree view). Requires SOLIDWORKS + PDM, same
 * as getPdmBom.
 */
export declare function getPdmBomTree(code: string, configuration?: string): Promise<PdmBomTreeLine[]>;
/**
 * Runs `PdmThumbnailService.exe configs <code>` (service/Program.cs's RunConfigurations - prints
 * every SOLIDWORKS configuration PDM knows about for `code` between "CONFIGS START"/"CONFIGS END"
 * markers) and parses it into a plain list, in whatever order PDM's own EdmStrLst5 reports them.
 * Includes PDM's "@" sentinel (meaning "the file's active configuration") alongside real
 * configuration names like "Default" - callers decide how to label/filter that.
 */
export declare function getPdmConfigurations(code: string): Promise<string[]>;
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
 * Flat BOM for a single ERP item code, same as getPdmBom but pulling every column the "BOM"
 * layout exposes instead of just code/quantity - see PdmBomDetailLine. Requires SOLIDWORKS + PDM,
 * same as getPdmBom.
 */
export declare function getPdmBomDetailed(code: string, configuration?: string): Promise<PdmBomDetailLine[]>;
//# sourceMappingURL=pdmBomCli.d.ts.map