/** Which PDM vault to read from, matching service/Interfaces/PDM.cs's "IT"/"BR" vault selection. */
export type PdmVault = "IT" | "BR";
export interface PdmSqlConfig {
    server: string;
    user: string;
    password: string;
    vault: PdmVault;
}
export interface RunningTask {
    taskInstanceId: number;
    taskId: number;
    taskName: string;
    taskStatus: number;
    attempt: number;
    startTime: Date | null;
    docString: string | null;
    host: string | null;
    initiatedBy: string | null;
}
interface CheckedInFile {
    documentId: number;
    filename: string;
    versionNo: number;
    checkedInLocalTime: Date | string;
    checkedInUtc: Date | string;
    username: string | null;
    fullName: string | null;
    comment: string | null;
    isDeleted: boolean;
    /** Full local vault path, or null if the file isn't linked into a (non-deleted) folder. */
    path: string | null;
}
export interface VaultFile {
    documentId: number;
    filename: string;
    /** Full local path, e.g. "C:\_CavannaPDM\CAD\PARTI\73 - PARTI SEMPLICI\11 - CARTER E PROTEZIONI\731110143578.SLDPRT". */
    path: string;
}
export interface PartAttributes {
    code: string;
    /** EPDM variable "Material" - the material grade/type, e.g. "INOX", "C40". */
    material: string | null;
    /** EPDM variable "ShapeAndMaterial" - the raw stock shape + material, e.g.
     * "TUBOLARE SALDATO INOX AISI 304", "LAMIERA PIANA INOX". */
    rawMaterial: string | null;
    /** EPDM variable "TOTAL_WEIGHT", parsed out of its "24.155 Kg" text, in kg. */
    totalWeight: number | null;
}
/**
 * Read-only connector to the SOLIDWORKS PDM vault database.
 *
 * Only SELECT/WITH queries are allowed — this is intentionally read-only,
 * mirroring the "pdm.reader" account in credentials/creds.
 */
export declare class PdmSql {
    private readonly config;
    private pool;
    constructor(overrides?: Partial<PdmSqlConfig>);
    private getPool;
    connect(): Promise<void>;
    close(): Promise<void>;
    /** Runs a read-only (SELECT/WITH) parameterized query and returns the recordset. */
    query<T>(queryText: string, params?: Record<string, unknown>): Promise<T[]>;
    /**
     * Checked-in .SLDASM files under \CAD\, from `since` (inclusive) up to `until` (exclusive,
     * defaults to now) - local vault time, same as the old hardcoded "today" window this replaces.
     * Also resolves each file's full local path via the same DocumentsInProjects/Projects join
     * findFileByCode uses, restricted to its \CAD\ project link (there can be only one, since the
     * EXISTS filter below already requires it) - null if that link has since gone away.
     */
    getCheckins(since: Date, until?: Date): Promise<CheckedInFile[]>;
    /**
     * Tasks from the Operations tab queue that haven't finished yet (queued or actively running).
     * A TaskInstances row with EndTime IS NULL means the task hasn't completed, regardless of
     * whether it's still waiting for a host or already executing. TaskInstanceID 1 is a permanent
     * placeholder row (TaskID/HostID/StartTime all NULL) that always has EndTime IS NULL, so rows
     * with no TaskID are excluded to avoid treating it as a stuck task.
     */
    getRunningTasks(): Promise<RunningTask[]>;
    /** True if any task is queued or running in the Operations tab queue. */
    hasRunningTasks(): Promise<boolean>;
    /**
     * Looks up a file by its exact filename (e.g. "731110143578.SLDPRT") and resolves its full
     * local path from Documents/DocumentsInProjects/Projects.Path - Projects.Path already stores
     * the vault-relative folder (e.g. "\CAD\PARTI\73 - PARTI SEMPLICI\11 - CARTER E PROTEZIONI\"),
     * so the local path is just the vault root + that + the filename. Validated against
     * data_raw/5.csv, which lists this exact file under this exact path.
     *
     * Returns null if the file doesn't exist, is deleted, or isn't linked into a (non-deleted)
     * folder.
     */
    findFileByCode(code: string): Promise<VaultFile | null>;
    /**
     * Finds every file under the vault's \CAD\ folder whose filename matches `pattern` (glob
     * style, e.g. "22*") and whose current lifecycle status is "Approvato", in any workflow
     * (EPDM scopes statuses per workflow, so "Approvato" can be several different StatusIDs -
     * matched here by name, not by a single hardcoded id). Validated against the live vault:
     * "22*" returns exactly the 2340 approved files actually filed under \CAD\NORM-COMM\22 -...
     *
     * One row per matching file, deduplicated by DocumentID (a file shared into more than one
     * folder would otherwise appear once per folder link).
     */
    findApprovedCadFiles(pattern: string): Promise<VaultFile[]>;
    /**
     * Material/raw-material/weight for many part codes at once, read straight from the vault's
     * own EPDM data-card variables (Variable/VariableValue) rather than SOLIDWORKS automation -
     * see PartAttributes for which variable backs which field. EPDM only writes a new
     * VariableValue row when a variable's value actually changes, not on every revision (e.g. a
     * part's weight might last have changed at revision 13 even though it's now at revision 24),
     * so this takes each variable's highest-RevisionNo row rather than requiring an exact match
     * against Documents.LatestRevisionNo - confirmed against the live vault, where a strict
     * equality match silently dropped TOTAL_WEIGHT for a part last re-weighed several revisions
     * before its current one.
     *
     * Matches by exact filename (`<code>.SLDPRT` / `<code>.SLDASM`) rather than stripping the
     * extension off every Documents row, so the comparison stays sargable; extension casing
     * varies in the vault ("...sldprt" vs "...SLDPRT") but the vault's collation is
     * case-insensitive like the rest of this file's queries, so a single-case literal matches
     * both. `codes` are queried exactly as given (just trimmed) - PDM's own filenames keep
     * whatever leading zero they have, and "ERP strips it, PDM keeps it" isn't actually universal
     * (some code families, e.g. "01*", keep the zero on both sides), so the caller is expected to
     * pass both the as-given and zero-stripped form as separate entries when they differ, same as
     * getLastPurchaseBatch. The result map is keyed by the zero-stripped/canonical form regardless
     * of which variant's filename actually existed, so PDM's and LN's own forms both resolve to
     * one entry.
     *
     * Chunked into PART_ATTRIBUTE_CHUNK_SIZE-sized batches to stay under SQL Server's ~2100
     * bound-parameter limit for the large code lists scripts/buildHvDb.ts passes in. Codes with
     * no matching document, or no variables at all, are simply absent from the result.
     */
    getPartAttributesBatch(codes: string[]): Promise<Map<string, PartAttributes>>;
}
export {};
//# sourceMappingURL=pdm_sql.d.ts.map