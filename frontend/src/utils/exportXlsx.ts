import ExcelJS from "exceljs";

export interface XlsxColumn<T> {
    header: string;
    width: number;
    /** Excel number format string (e.g. "#,##0.00") - omit for plain text columns. */
    numFmt?: string;
    value: (row: T) => string | number | null;
    /** Marks a cell as an estimate (e.g. buildHvDb.ts's rolled-up assembly cost) - rendered
     * italic/grey so it stands out from a real recorded value, same intent as the grid's
     * "(st.)" suffix/hvr-tree-computed style. */
    isEstimate?: (row: T) => boolean;
}

export interface XlsxExportOptions<T> {
    filename: string;
    sheetName: string;
    /** Plain lines of context (range, source, filters applied, export timestamp, ...) shown
     * above the table so the file is self-describing once it's out of the app. */
    infoLines: string[];
    columns: XlsxColumn<T>[];
    rows: T[];
}

const HEADER_FILL = "FF2F5597";
const HEADER_FONT = "FFFFFFFF";
const ESTIMATE_FONT = "FF808080";
const INFO_FONT = "FF595959";

/**
 * Builds a single-sheet .xlsx from `rows` and triggers a browser download - always the full
 * array passed in, never scoped to whatever ag-grid happens to be paginating/showing at the
 * moment (callers pass the complete fetched dataset, e.g. HvRangeView's flatRows/treeRows, not
 * its paginated or collapsed view). Formatting: bold white-on-blue header row with autofilter,
 * frozen below the header, per-column widths/number formats, italic grey for estimated values.
 */
export async function exportToXlsx<T>(options: XlsxExportOptions<T>): Promise<void> {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = "conformita";
    workbook.created = new Date();

    const sheet = workbook.addWorksheet(options.sheetName, {
        views: [{ state: "frozen", ySplit: options.infoLines.length + 2 }],
    });
    sheet.columns = options.columns.map((column) => ({ width: column.width }));

    for (const line of options.infoLines) {
        const row = sheet.addRow([line]);
        row.getCell(1).font = { italic: true, color: { argb: INFO_FONT } };
    }
    sheet.addRow([]);

    const headerRow = sheet.addRow(options.columns.map((column) => column.header));
    headerRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: HEADER_FONT } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_FILL } };
        cell.alignment = { vertical: "middle", wrapText: true };
    });
    sheet.autoFilter = {
        from: { row: headerRow.number, column: 1 },
        to: { row: headerRow.number, column: options.columns.length },
    };

    for (const row of options.rows) {
        const excelRow = sheet.addRow(options.columns.map((column) => column.value(row)));
        options.columns.forEach((column, index) => {
            const cell = excelRow.getCell(index + 1);
            if (column.numFmt) {
                cell.numFmt = column.numFmt;
            }
            if (column.isEstimate?.(row)) {
                cell.font = { italic: true, color: { argb: ESTIMATE_FONT } };
            }
        });
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = options.filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}
