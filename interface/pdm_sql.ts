import sql from "mssql";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Which PDM vault to read from, matching service/Interfaces/PDM.cs's "IT"/"BR" vault selection. */
export type PdmVault = "IT" | "BR";

const VAULT_DATABASES: Record<PdmVault, string> = {
    IT: "_CavannaPDM",
    BR: "_CavannaPDM_BR",
};

export interface PdmSqlConfig {
    server: string;
    user: string;
    password: string;
    vault: PdmVault;
}

/** Reads the plaintext `account` / `pw` / `server` lines out of credentials/creds. */
function loadCredsFile(): { account: string; pw: string; server: string } {
    const path = join(__dirname, "..", "credentials", "creds");
    const text = readFileSync(path, "utf8");
    let account: string | undefined;
    let pw: string | undefined;
    let server: string | undefined;
    for (const rawLine of text.split(/\r?\n/)) {
        const match = /^(account|pw|server):\s*"(.*)"\s*$/.exec(rawLine.trim());
        if (!match) {
            continue;
        }
        const key = match[1]!;
        const value = match[2]!;
        if (key === "account") account = value;
        else if (key === "pw") pw = value;
        else if (key === "server") server = value;
    }
    if (!account || !pw || !server) {
        throw new Error(`Could not parse account/pw/server from ${path}`);
    }
    return { account, pw, server };
}

/** Resolves connection settings from env vars (PDM_SQL_*), falling back to credentials/creds. */
function resolveConfig(overrides: Partial<PdmSqlConfig>): PdmSqlConfig {
    const vault = overrides.vault ?? "IT";
    const server = overrides.server ?? process.env.PDM_SQL_SERVER;
    const user = overrides.user ?? process.env.PDM_SQL_USER;
    const password = overrides.password ?? process.env.PDM_SQL_PASSWORD;
    if (server && user && password) {
        return { server, user, password, vault };
    }
    const creds = loadCredsFile();
    return {
        server: server ?? creds.server,
        user: user ?? creds.account,
        password: password ?? creds.pw,
        vault,
    };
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

interface CheckedInFileRow {
    DocumentID: number;
    Filename: string;
    VersionNo: number;
    CheckedInLocalTime: Date | string;
    CheckedInUTC: Date | string;
    Username: string | null;
    FullName: string | null;
    Comment: string | null;
    IsDeleted: 'Yes' | 'No';
    FolderPath: string | null;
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
interface RunningTaskRow {
    TaskInstanceID: number;
    TaskID: number;
    TaskName: string;
    TaskStatus: number;
    Attempt: number;
    StartTime: Date | null;
    DocString: string | null;
    HostName: string | null;
    Username: string | null;
}

export interface VaultFile {
    documentId: number;
    filename: string;
    /** Full local path, e.g. "C:\_CavannaPDM\CAD\PARTI\73 - PARTI SEMPLICI\11 - CARTER E PROTEZIONI\731110143578.SLDPRT". */
    path: string;
}

interface VaultFileRow {
    DocumentID: number;
    Filename: string;
    FolderPath: string;
}

/** Converts a glob-style pattern ("22*", "22?3") into a SQL LIKE pattern, escaping any literal %, _, or \ first. */
function globToSqlLike(pattern: string): string {
    const escaped = pattern.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    return escaped.replace(/\*/g, "%").replace(/\?/g, "_");
}

/** ERP (LN) cleans a leading '0' off its own item codes, PDM's filenames keep it - same
 * normalization app.ts's stripLeadingZero uses to match the two sides' codes. */
function stripLeadingZero(code: string): string {
    return code.length > 1 && code.startsWith("0") ? code.slice(1) : code;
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

interface PartAttributeRow {
    filename: string;
    variableName: string;
    valueText: string | null;
}

const PART_ATTRIBUTE_VARIABLES = ["Material", "ShapeAndMaterial", "TOTAL_WEIGHT"] as const;
// Each code contributes 2 bound filename params (.SLDPRT/.SLDASM) - SQL Server caps a query at
// ~2100 bound parameters, so 500 codes (1000 params) leaves comfortable headroom.
const PART_ATTRIBUTE_CHUNK_SIZE = 500;

/**
 * Read-only connector to the SOLIDWORKS PDM vault database.
 *
 * Only SELECT/WITH queries are allowed — this is intentionally read-only,
 * mirroring the "pdm.reader" account in credentials/creds.
 */
export class PdmSql {
    private readonly config: PdmSqlConfig;
    private pool: sql.ConnectionPool | null = null;

    constructor(overrides: Partial<PdmSqlConfig> = {}) {
        this.config = resolveConfig(overrides);
    }

    private async getPool(): Promise<sql.ConnectionPool> {
        if (this.pool) {
            return this.pool;
        }
        const pool = new sql.ConnectionPool({
            server: this.config.server,
            user: this.config.user,
            password: this.config.password,
            database: VAULT_DATABASES[this.config.vault],
            // mssql's default requestTimeout is 15s, which "Add family"'s pattern scan over the
            // whole \CAD\ tree can legitimately exceed on a large vault - without this it fails
            // with an ETIMEOUT instead of just taking a while.
            requestTimeout: 60_000,
            connectionTimeout: 30_000,
            options: {
                encrypt: true,
                trustServerCertificate: true,
            },
        });
        this.pool = await pool.connect();
        return this.pool;
    }

    async connect(): Promise<void> {
        await this.getPool();
    }

    async close(): Promise<void> {
        if (this.pool) {
            await this.pool.close();
            this.pool = null;
        }
    }

    /** Runs a read-only (SELECT/WITH) parameterized query and returns the recordset. */
    async query<T>(queryText: string, params: Record<string, unknown> = {}): Promise<T[]> {
        if (!/^\s*(select|with)\b/i.test(queryText)) {
            throw new Error("PdmSql is read-only: only SELECT/WITH queries are allowed.");
        }
        const pool = await this.getPool();
        const request = pool.request();
        for (const [name, value] of Object.entries(params)) {
            request.input(name, value);
        }
        const result = await request.query<T>(queryText);
        return result.recordset;
    }

    /**
     * Checked-in .SLDASM files under \CAD\, from `since` (inclusive) up to `until` (exclusive,
     * defaults to now) - local vault time, same as the old hardcoded "today" window this replaces.
     * Also resolves each file's full local path via the same DocumentsInProjects/Projects join
     * findFileByCode uses, restricted to its \CAD\ project link (there can be only one, since the
     * EXISTS filter below already requires it) - null if that link has since gone away.
     */
    async getCheckins(since: Date, until: Date = new Date()): Promise<CheckedInFile[]> {
        const query = `SELECT
        D.DocumentID,
        D.Filename,
        R.RevNr AS VersionNo,
        DATEADD(minute, DATEDIFF(minute, GETUTCDATE(), GETDATE()), R.Date) AS CheckedInLocalTime,
        R.Date AS CheckedInUTC,
        U.Username,
        U.FullName,
        R.Comment,
        CASE WHEN D.Deleted = 1 THEN 'Yes' ELSE 'No' END AS IsDeleted,
        Folder.FolderPath
    FROM Revisions R
    INNER JOIN Documents D
        ON R.DocumentID = D.DocumentID
    LEFT JOIN Users U
        ON R.UserID = U.UserID
    OUTER APPLY (
        SELECT TOP 1 P.Path AS FolderPath
        FROM DocumentsInProjects DIP
        INNER JOIN Projects P
            ON DIP.ProjectID = P.ProjectID
        WHERE DIP.DocumentID = D.DocumentID
          AND DIP.Deleted = 0
          AND (
              P.Path = '.\CAD'
              OR P.Path LIKE '.\CAD\%'
              OR P.Path LIKE '%\CAD'
              OR P.Path LIKE '%\CAD\%'
          )
        ORDER BY DIP.ProjectID
    ) AS Folder
    WHERE DATEADD(minute, DATEDIFF(minute, GETUTCDATE(), GETDATE()), R.Date) >= @since
      AND DATEADD(minute, DATEDIFF(minute, GETUTCDATE(), GETDATE()), R.Date) < @until
      AND D.Filename LIKE '%.SLDASM'
      AND EXISTS (
          SELECT 1
          FROM DocumentsInProjects DIP
          INNER JOIN Projects P
              ON DIP.ProjectID = P.ProjectID
          WHERE DIP.DocumentID = D.DocumentID
            AND DIP.Deleted = 0
            AND (
                P.Path = '.\CAD'
                OR P.Path LIKE '.\CAD\%'
                OR P.Path LIKE '%\CAD'
                OR P.Path LIKE '%\CAD\%'
            )
      )
    ORDER BY CheckedInLocalTime DESC;`;

        const rows = await this.query<CheckedInFileRow>(query, { since, until });
        const vaultRoot = `C:\\${VAULT_DATABASES[this.config.vault]}`;

        return rows.map((row) => ({
            documentId: row.DocumentID,
            filename: row.Filename,
            versionNo: row.VersionNo,
            checkedInLocalTime: row.CheckedInLocalTime,
            checkedInUtc: row.CheckedInUTC,
            username: row.Username,
            fullName: row.FullName,
            comment: row.Comment,
            isDeleted: row.IsDeleted === 'Yes',
            path: row.FolderPath ? `${vaultRoot}${row.FolderPath}${row.Filename}` : null,
        }));
    }


    /**
     * Tasks from the Operations tab queue that haven't finished yet (queued or actively running).
     * A TaskInstances row with EndTime IS NULL means the task hasn't completed, regardless of
     * whether it's still waiting for a host or already executing. TaskInstanceID 1 is a permanent
     * placeholder row (TaskID/HostID/StartTime all NULL) that always has EndTime IS NULL, so rows
     * with no TaskID are excluded to avoid treating it as a stuck task.
     */
    async getRunningTasks(): Promise<RunningTask[]> {
        const rows = await this.query<RunningTaskRow>(`
            SELECT
                ti.TaskInstanceID,
                ti.TaskID,
                t.TaskName,
                ti.TaskStatus,
                ti.Attempt,
                ti.StartTime,
                ti.DocString,
                h.HostName,
                u.Username
            FROM TaskInstances ti
            JOIN Tasks t ON t.TaskID = ti.TaskID
            LEFT JOIN Hosts h ON h.HostID = ti.HostID
            LEFT JOIN Users u ON u.UserID = ti.InitUserID
            WHERE ti.EndTime IS NULL AND ti.TaskID IS NOT NULL
            ORDER BY ti.TaskInstanceID DESC
        `);
        return rows.map((row) => ({
            taskInstanceId: row.TaskInstanceID,
            taskId: row.TaskID,
            taskName: row.TaskName,
            taskStatus: row.TaskStatus,
            attempt: row.Attempt,
            startTime: row.StartTime,
            docString: row.DocString,
            host: row.HostName,
            initiatedBy: row.Username,
        }));
    }

    /** True if any task is queued or running in the Operations tab queue. */
    async hasRunningTasks(): Promise<boolean> {
        const rows = await this.query<{ TaskInstanceID: number }>(
            "SELECT TOP 1 TaskInstanceID FROM TaskInstances WHERE EndTime IS NULL AND TaskID IS NOT NULL",
        );
        return rows.length > 0;
    }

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
    async findFileByCode(code: string): Promise<VaultFile | null> {
        const rows = await this.query<VaultFileRow>(
            `SELECT TOP 1 d.DocumentID AS DocumentID, d.Filename AS Filename, p.Path AS FolderPath
             FROM Documents d
             JOIN DocumentsInProjects dp ON dp.DocumentID = d.DocumentID AND dp.Deleted = 0
             JOIN Projects p ON p.ProjectID = dp.ProjectID AND p.Deleted = 0
             WHERE d.Filename = @code AND d.Deleted = 0
             ORDER BY d.DocumentID`,
            { code },
        );
        const row = rows[0];
        if (!row) {
            return null;
        }
        const vaultRoot = `C:\\${VAULT_DATABASES[this.config.vault]}`;
        return {
            documentId: row.DocumentID,
            filename: row.Filename,
            path: `${vaultRoot}${row.FolderPath}${row.Filename}`,
        };
    }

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
    async findApprovedCadFiles(pattern: string): Promise<VaultFile[]> {
        const rows = await this.query<VaultFileRow>(
            `SELECT d.DocumentID AS DocumentID, d.Filename AS Filename, p.Path AS FolderPath
             FROM Documents d
             JOIN DocumentsInProjects dp ON dp.DocumentID = d.DocumentID AND dp.Deleted = 0
             JOIN Projects p ON p.ProjectID = dp.ProjectID AND p.Deleted = 0
             JOIN Status s ON s.StatusID = d.CurrentStatusID
             WHERE d.Filename LIKE @pattern ESCAPE '\\'
               AND p.Path LIKE '\\CAD\\%'
               AND s.Name = 'Approvato'
               AND d.Deleted = 0
             ORDER BY d.Filename`,
            { pattern: globToSqlLike(pattern) },
        );

        const vaultRoot = `C:\\${VAULT_DATABASES[this.config.vault]}`;
        const seen = new Set<number>();
        const files: VaultFile[] = [];
        for (const row of rows) {
            if (seen.has(row.DocumentID)) {
                continue;
            }
            seen.add(row.DocumentID);
            files.push({
                documentId: row.DocumentID,
                filename: row.Filename,
                path: `${vaultRoot}${row.FolderPath}${row.Filename}`,
            });
        }
        return files;
    }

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
    async getPartAttributesBatch(codes: string[]): Promise<Map<string, PartAttributes>> {
        const result = new Map<string, PartAttributes>();
        const uniqueCodes = [...new Set(codes.map((code) => code.trim()))];

        for (let i = 0; i < uniqueCodes.length; i += PART_ATTRIBUTE_CHUNK_SIZE) {
            const chunk = uniqueCodes.slice(i, i + PART_ATTRIBUTE_CHUNK_SIZE);
            const params: Record<string, unknown> = {};
            const filenameParams: string[] = [];
            chunk.forEach((code, idx) => {
                const prtKey = `p${idx}`;
                const asmKey = `a${idx}`;
                params[prtKey] = `${code}.SLDPRT`;
                params[asmKey] = `${code}.SLDASM`;
                filenameParams.push(`@${prtKey}`, `@${asmKey}`);
            });

            const rows = await this.query<PartAttributeRow>(
                `SELECT d.Filename AS filename, v.VariableName AS variableName, latest.ValueText AS valueText
                 FROM Documents d
                 JOIN Variable v ON v.VariableName IN ('${PART_ATTRIBUTE_VARIABLES.join("', '")}')
                 CROSS APPLY (
                     SELECT TOP 1 vv.ValueText
                     FROM VariableValue vv
                     WHERE vv.DocumentID = d.DocumentID AND vv.VariableID = v.VariableID
                     ORDER BY vv.RevisionNo DESC
                 ) AS latest
                 WHERE d.Deleted = 0
                   AND d.Filename IN (${filenameParams.join(", ")})`,
                params,
            );

            for (const row of rows) {
                const code = stripLeadingZero(row.filename.replace(/\.(sldprt|sldasm)$/i, ""));
                let attrs = result.get(code);
                if (!attrs) {
                    attrs = { code, material: null, rawMaterial: null, totalWeight: null };
                    result.set(code, attrs);
                }
                const value = row.valueText?.trim() || null;
                if (row.variableName === "Material") {
                    attrs.material = value;
                } else if (row.variableName === "ShapeAndMaterial") {
                    attrs.rawMaterial = value;
                } else if (row.variableName === "TOTAL_WEIGHT") {
                    attrs.totalWeight = value ? parseFloat(value) : null;
                }
            }
        }

        return result;
    }
}
