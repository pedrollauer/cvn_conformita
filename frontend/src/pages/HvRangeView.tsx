import { useEffect, useMemo, useState } from "react";
import { AgGridReact } from "ag-grid-react";
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef, type ValueFormatterParams } from "ag-grid-community";
import { PageHeader } from "../components/PageHeader";
import { ChartSpinner } from "../components/ChartSpinner";
import { HvSlider } from "../components/HvSlider";
import { TreeCodeCell, type TreeGridContext } from "../components/TreeCodeCell";
import { useTreeCollapse, type DisplayTreeRow } from "../hooks/useTreeCollapse";
import { getHvDbBom, getHvDbBomTree, getHvDbRange } from "../api";
import { exportToXlsx, type XlsxColumn } from "../utils/exportXlsx";
import type { HvBomSource, HvBomView, HvDbBomRow, HvDbBomTreeRow, InflationMethod, ProjectRange } from "../types";
import "./HvRangeView.css";

ModuleRegistry.registerModules([AllCommunityModule]);

function adjustedPriceFormatter(params: ValueFormatterParams<HvDbBomRow, number | null>): string {
    if (params.value == null) {
        return params.data?.lastPurchaseUnitPrice == null ? "" : "—";
    }
    return params.value.toLocaleString("it-IT", { maximumFractionDigits: 2 });
}

// Single consolidated "Prezzo" column - a real purchase price when there is one, LN's standing
// estimate (tticpr007100) marked "(stima LN)" otherwise, replacing what used to be two separate
// "Ultimo prezzo"/"Prezzo stimato (LN)" columns.
function consolidatedPriceFormatter(params: {
    value: number | null;
    data?: Pick<HvDbBomRow, "lastPurchaseUnitPrice" | "estimatedCostDate">;
}): string {
    if (params.value == null) {
        return "";
    }
    const formatted = params.value.toLocaleString("it-IT", { maximumFractionDigits: 2 });
    if (params.data?.lastPurchaseUnitPrice != null) {
        return formatted;
    }
    const year = params.data?.estimatedCostDate ? new Date(params.data.estimatedCostDate).getFullYear() : null;
    return year ? `${formatted} (stima LN, ${year})` : `${formatted} (stima LN)`;
}

// backend/interface/presentValue.ts's precomputed hv.db columns - already EUR-denominated (any
// non-EUR native price was converted with a live rate at build/patch time), so unlike
// adjustedPriceFormatter there's no separate currency to fall back to or display.
function presentValueFormatter(params: { value: number | null }): string {
    if (params.value == null) {
        return "";
    }
    return params.value.toLocaleString("it-IT", { maximumFractionDigits: 2 });
}

const FLAT_DEFAULT_COL_DEF: ColDef<HvDbBomRow> = {
    sortable: true,
    filter: true,
    resizable: true,
};

const FLAT_COLUMN_DEFS: ColDef<HvDbBomRow>[] = [
    { field: "project", headerName: "Progetto", flex: 1, minWidth: 120, filter: "agTextColumnFilter" },
    { field: "code", headerName: "Codice", flex: 2, minWidth: 160, filter: "agTextColumnFilter" },
    { field: "quantity", headerName: "Quantità", flex: 1, minWidth: 110, filter: "agNumberColumnFilter" },
    { field: "description", headerName: "Descrizione", flex: 3, minWidth: 220, filter: "agTextColumnFilter" },
    { field: "rawMaterial", headerName: "Materiale grezzo", flex: 1, minWidth: 160, filter: "agTextColumnFilter" },
    { field: "material", headerName: "Materiale", flex: 1, minWidth: 140, filter: "agTextColumnFilter" },
    { field: "totalWeight", headerName: "Peso (kg)", flex: 1, minWidth: 110, filter: "agNumberColumnFilter" },
    {
        colId: "price",
        headerName: "Prezzo",
        flex: 1,
        minWidth: 160,
        filter: "agNumberColumnFilter",
        valueGetter: (params) => (params.data ? params.data.lastPurchaseUnitPrice ?? params.data.estimatedUnitPrice : null),
        valueFormatter: consolidatedPriceFormatter,
        cellClassRules: {
            "hvr-estimated": (params) => params.data?.lastPurchaseUnitPrice == null && params.data?.estimatedUnitPrice != null,
        },
    },
    {
        field: "inflationAdjustedPrice",
        headerName: "Prezzo corretto",
        flex: 1,
        minWidth: 130,
        filter: "agNumberColumnFilter",
        valueFormatter: adjustedPriceFormatter,
    },
    {
        field: "presentValueNic",
        headerName: "Valore attuale (NIC, EUR)",
        flex: 1,
        minWidth: 150,
        filter: "agNumberColumnFilter",
        valueFormatter: presentValueFormatter,
    },
    {
        field: "presentValuePpi",
        headerName: "Valore attuale (PPI, EUR)",
        flex: 1,
        minWidth: 150,
        filter: "agNumberColumnFilter",
        valueFormatter: presentValueFormatter,
    },
    { field: "currency", headerName: "Valuta", flex: 1, minWidth: 90, filter: "agTextColumnFilter" },
];

// Tree rows that have no direct purchase price get buildHvDb.ts's rolled-up (sum-of-children)
// cost instead - marked "(st.)" and italic (see .hvr-tree-computed) so it doesn't look like a
// real LN purchase price. When some direct child was left out of that sum (itself unpriced, or a
// currency mismatch), the rollup is a lower bound rather than the full cost - marked "(st., min.)"
// and amber (.hvr-tree-partial) so that distinction doesn't get lost in the italics.
function treePriceFormatter(
    params: ValueFormatterParams<DisplayTreeRow<HvDbBomTreeRow>, number | null>,
): string {
    if (params.value == null) {
        return "";
    }
    const formatted = params.value.toLocaleString("it-IT", { maximumFractionDigits: 2 });
    if (params.data?.isPartialCost) {
        return `${formatted} (st., min.)`;
    }
    return params.data?.isComputedCost ? `${formatted} (st.)` : formatted;
}

// Tree counterpart to consolidatedPriceFormatter - also folds in treePriceFormatter's
// rolled-up/partial markers, since this single column can show either a direct-or-rolled-up
// unitPrice or the estimated fallback.
function consolidatedTreePriceFormatter(params: {
    value: number | null;
    data?: Pick<DisplayTreeRow<HvDbBomTreeRow>, "unitPrice" | "isComputedCost" | "isPartialCost" | "estimatedCostDate">;
}): string {
    if (params.value == null) {
        return "";
    }
    const formatted = params.value.toLocaleString("it-IT", { maximumFractionDigits: 2 });
    if (params.data?.unitPrice != null) {
        if (params.data.isPartialCost) {
            return `${formatted} (st., min.)`;
        }
        return params.data.isComputedCost ? `${formatted} (st.)` : formatted;
    }
    const year = params.data?.estimatedCostDate ? new Date(params.data.estimatedCostDate).getFullYear() : null;
    return year ? `${formatted} (stima LN, ${year})` : `${formatted} (stima LN)`;
}

const TREE_DEFAULT_COL_DEF: ColDef<DisplayTreeRow<HvDbBomTreeRow>> = {
    sortable: false,
    filter: false,
    resizable: true,
};

const TREE_COLUMN_DEFS: ColDef<DisplayTreeRow<HvDbBomTreeRow>>[] = [
    { field: "project", headerName: "Progetto", flex: 1, minWidth: 110 },
    { field: "code", headerName: "Codice", flex: 2, minWidth: 240, cellRenderer: TreeCodeCell },
    { field: "ownQuantity", headerName: "Quantità (nel padre)", flex: 1, minWidth: 160 },
    { field: "totalQuantity", headerName: "Quantità totale", flex: 1, minWidth: 140 },
    { field: "description", headerName: "Descrizione", flex: 3, minWidth: 220 },
    { field: "rawMaterial", headerName: "Materiale grezzo", flex: 1, minWidth: 160 },
    { field: "material", headerName: "Materiale", flex: 1, minWidth: 140 },
    { field: "totalWeight", headerName: "Peso (kg)", flex: 1, minWidth: 110 },
    {
        colId: "price",
        headerName: "Prezzo",
        flex: 1,
        minWidth: 160,
        valueGetter: (params) => (params.data ? params.data.unitPrice ?? params.data.estimatedUnitPrice : null),
        valueFormatter: consolidatedTreePriceFormatter,
        cellClassRules: {
            "hvr-tree-partial": (params) => params.data?.unitPrice != null && params.data?.isPartialCost === true,
            "hvr-tree-computed": (params) =>
                params.data?.unitPrice != null && params.data?.isComputedCost === true && !params.data?.isPartialCost,
            "hvr-estimated": (params) => params.data?.unitPrice == null && params.data?.estimatedUnitPrice != null,
        },
    },
    {
        field: "inflationAdjustedPrice",
        headerName: "Prezzo corretto",
        flex: 1,
        minWidth: 130,
        valueFormatter: treePriceFormatter,
        cellClassRules: {
            "hvr-tree-partial": (params) => params.data?.isPartialCost === true,
            "hvr-tree-computed": (params) => params.data?.isComputedCost === true && !params.data?.isPartialCost,
        },
    },
    {
        field: "presentValueNic",
        headerName: "Valore attuale (NIC, EUR)",
        flex: 1,
        minWidth: 150,
        valueFormatter: presentValueFormatter,
    },
    {
        field: "presentValuePpi",
        headerName: "Valore attuale (PPI, EUR)",
        flex: 1,
        minWidth: 150,
        valueFormatter: presentValueFormatter,
    },
    { field: "currency", headerName: "Valuta", flex: 1, minWidth: 90 },
];

// Mirrors FLAT_COLUMN_DEFS, for the "Esporta .xlsx" button - exports the full flatRows array
// (never ag-grid's current page), so this is independent of pagination/filter state.
const FLAT_XLSX_COLUMNS: XlsxColumn<HvDbBomRow>[] = [
    { header: "Progetto", width: 14, value: (row) => row.project },
    { header: "Codice", width: 20, value: (row) => row.code },
    { header: "Quantità", width: 12, numFmt: "#,##0.####", value: (row) => row.quantity },
    { header: "Descrizione", width: 45, value: (row) => row.description },
    { header: "Materiale grezzo", width: 28, value: (row) => row.rawMaterial },
    { header: "Materiale", width: 20, value: (row) => row.material },
    { header: "Peso (kg)", width: 12, numFmt: "#,##0.000", value: (row) => row.totalWeight },
    { header: "Ultimo prezzo", width: 14, numFmt: "#,##0.00", value: (row) => row.lastPurchaseUnitPrice },
    {
        header: "Prezzo stimato (LN)",
        width: 16,
        numFmt: "#,##0.00",
        value: (row) => row.estimatedUnitPrice,
        isEstimate: (row) => row.estimatedUnitPrice !== null,
    },
    {
        header: "Data stima LN",
        width: 14,
        value: (row) => (row.estimatedCostDate ? row.estimatedCostDate.slice(0, 10) : null),
        isEstimate: (row) => row.estimatedUnitPrice !== null,
    },
    { header: "Prezzo corretto", width: 14, numFmt: "#,##0.00", value: (row) => row.inflationAdjustedPrice },
    { header: "Valore attuale (NIC, EUR)", width: 18, numFmt: "#,##0.00", value: (row) => row.presentValueNic },
    { header: "Valore attuale (PPI, EUR)", width: 18, numFmt: "#,##0.00", value: (row) => row.presentValuePpi },
    { header: "Valuta", width: 10, value: (row) => row.currency ?? row.estimatedCurrency },
];

// Mirrors TREE_COLUMN_DEFS, plus a plain "Livello"/"Stimato" column since Excel can't rely on
// indentation/italics alone for someone who wants to sort or filter by either. Codice is also
// indented with spaces so the hierarchy still reads visually even without the grid's toggle UI.
const TREE_XLSX_COLUMNS: XlsxColumn<HvDbBomTreeRow>[] = [
    { header: "Progetto", width: 14, value: (row) => row.project },
    { header: "Livello", width: 9, numFmt: "0", value: (row) => row.level },
    { header: "Codice", width: 26, value: (row) => "  ".repeat(row.level) + row.code },
    { header: "Quantità (nel padre)", width: 18, numFmt: "#,##0.####", value: (row) => row.ownQuantity },
    { header: "Quantità totale", width: 16, numFmt: "#,##0.####", value: (row) => row.totalQuantity },
    { header: "Descrizione", width: 45, value: (row) => row.description },
    { header: "Materiale grezzo", width: 28, value: (row) => row.rawMaterial },
    { header: "Materiale", width: 20, value: (row) => row.material },
    { header: "Peso (kg)", width: 12, numFmt: "#,##0.000", value: (row) => row.totalWeight },
    {
        header: "Prezzo unitario",
        width: 14,
        numFmt: "#,##0.00",
        value: (row) => row.unitPrice,
        isEstimate: (row) => row.isComputedCost,
    },
    {
        header: "Prezzo stimato (LN)",
        width: 16,
        numFmt: "#,##0.00",
        value: (row) => row.estimatedUnitPrice,
        isEstimate: (row) => row.estimatedUnitPrice !== null,
    },
    {
        header: "Data stima LN",
        width: 14,
        value: (row) => (row.estimatedCostDate ? row.estimatedCostDate.slice(0, 10) : null),
        isEstimate: (row) => row.estimatedUnitPrice !== null,
    },
    {
        header: "Prezzo corretto",
        width: 14,
        numFmt: "#,##0.00",
        value: (row) => row.inflationAdjustedPrice,
        isEstimate: (row) => row.isComputedCost,
    },
    { header: "Valore attuale (NIC, EUR)", width: 18, numFmt: "#,##0.00", value: (row) => row.presentValueNic },
    { header: "Valore attuale (PPI, EUR)", width: 18, numFmt: "#,##0.00", value: (row) => row.presentValuePpi },
    { header: "Stimato", width: 9, value: (row) => (row.isComputedCost ? "Sì" : "No") },
    {
        header: "Stima parziale",
        width: 13,
        value: (row) => (row.isPartialCost ? "Sì (min.)" : row.isComputedCost ? "No (completa)" : ""),
    },
    { header: "Valuta", width: 10, value: (row) => row.currency ?? row.estimatedCurrency },
];

const SOURCE_OPTIONS: { value: HvBomSource; label: string }[] = [
    { value: "pdm", label: "PDM" },
    { value: "ln", label: "LN" },
];

const VIEW_OPTIONS: { value: HvBomView; label: string }[] = [
    { value: "flat", label: "Flat" },
    { value: "tree", label: "Albero" },
];

const INFLATION_OPTIONS: { value: InflationMethod; label: string }[] = [
    { value: "none", label: "Nessuna correzione" },
    { value: "istat-nic", label: "ISTAT NIC (prezzi al consumo)" },
    { value: "istat-ppi-metal", label: "ISTAT PPI metalmeccanico" },
    { value: "fixed-rate", label: "Tasso fisso annuo" },
];

interface BomSummary {
    totalRows: number;
    // No price at all - neither a real purchase nor LN's estimated/standard cost fallback.
    rowsWithoutCost: number;
    // EUR, sum of presentValueNic/presentValuePpi * quantity across every priced row that has one
    // (see backend/interface/presentValue.ts) - already EUR-denominated, so no per-currency
    // bucketing needed here.
    presentValueNicTotal: number;
    presentValuePpiTotal: number;
}

// Only meaningful over the flat (leaf-only) view - summing quantity*price across a tree would
// double-count every assembly alongside its own children.
function summarize(rows: HvDbBomRow[]): BomSummary {
    let presentValueNicTotal = 0;
    let presentValuePpiTotal = 0;
    for (const row of rows) {
        const hasPrice = row.lastPurchaseUnitPrice !== null || row.estimatedUnitPrice !== null;
        if (!hasPrice) {
            continue;
        }
        if (row.presentValueNic !== null) {
            presentValueNicTotal += row.presentValueNic * row.quantity;
        }
        if (row.presentValuePpi !== null) {
            presentValuePpiTotal += row.presentValuePpi * row.quantity;
        }
    }
    return {
        totalRows: rows.length,
        rowsWithoutCost: rows.filter((row) => row.lastPurchaseUnitPrice === null && row.estimatedUnitPrice === null).length,
        presentValueNicTotal,
        presentValuePpiTotal,
    };
}

// What was actually fetched, captured at fetch time - decoupled from the live form controls so
// an export triggered after fiddling with the slider/dropdowns (without re-clicking "Carica")
// still describes the data that's actually on screen, not whatever the controls currently show.
interface LastFetch {
    range: [number, number];
    source: HvBomSource;
    view: HvBomView;
    inflation: InflationMethod;
    rate: number | undefined;
}

function formatInflationLabel(inflation: InflationMethod, rate: number | undefined): string {
    const label = INFLATION_OPTIONS.find((option) => option.value === inflation)?.label ?? inflation;
    return inflation === "fixed-rate" && rate !== undefined ? `${label} (${rate}%/anno)` : label;
}

function buildInfoLines(fetch: LastFetch, rowCount: number): string[] {
    return [
        `Fonte: ${fetch.source.toUpperCase()}   Vista: ${fetch.view === "tree" ? "Albero" : "Flat"}   ` +
            `Intervallo progetti: HV${fetch.range[0]} - HV${fetch.range[1]}`,
        `Correzione inflazione: ${formatInflationLabel(fetch.inflation, fetch.rate)}   ` +
            `Righe: ${rowCount.toLocaleString("it-IT")}   Esportato il: ${new Date().toLocaleString("it-IT")}`,
    ];
}

function SourceToggle({ value, onChange }: { value: HvBomSource; onChange: (value: HvBomSource) => void }) {
    return (
        <div className="hvr-toggle" role="radiogroup">
            {SOURCE_OPTIONS.map((option) => (
                <label key={option.value} className="hvr-toggle-option">
                    <input
                        type="radio"
                        name="hvr-source"
                        value={option.value}
                        checked={value === option.value}
                        onChange={() => onChange(option.value)}
                    />
                    {option.label}
                </label>
            ))}
        </div>
    );
}

function ViewToggle({ value, onChange }: { value: HvBomView; onChange: (value: HvBomView) => void }) {
    return (
        <div className="hvr-toggle" role="radiogroup">
            {VIEW_OPTIONS.map((option) => (
                <label key={option.value} className="hvr-toggle-option">
                    <input
                        type="radio"
                        name="hvr-view"
                        value={option.value}
                        checked={value === option.value}
                        onChange={() => onChange(option.value)}
                    />
                    {option.label}
                </label>
            ))}
        </div>
    );
}

// Multi-project BOM view backed by C:\db\hv.db's precomputed snapshot (scripts/buildHvDb.ts) -
// unlike /hv (HvView.tsx), which queries PDM/LN live for exactly one project, this reads the
// snapshot so a whole HV-number range can come back in a single query. "Flat" is the merged
// leaf-only view (PDM/LN tables); "Albero" is the full per-project tree (PDM_TREE/LN_TREE,
// assembly rows included, each with buildHvDb.ts's rolled-up cost when it has no purchase price
// of its own) - same collapse/expand UI as HvView's single-project tree, via useTreeCollapse.
export function HvRangeView() {
    const [dbRange, setDbRange] = useState<ProjectRange | null>(null);
    const [range, setRange] = useState<[number, number] | null>(null);
    const [source, setSource] = useState<HvBomSource>("pdm");
    const [view, setView] = useState<HvBomView>("flat");
    const [inflation, setInflation] = useState<InflationMethod>("none");
    const [ratePercent, setRatePercent] = useState(3);
    const [flatRows, setFlatRows] = useState<HvDbBomRow[] | null>(null);
    const [treeRows, setTreeRows] = useState<HvDbBomTreeRow[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [lastFetch, setLastFetch] = useState<LastFetch | null>(null);
    const [exporting, setExporting] = useState(false);

    useEffect(() => {
        getHvDbRange()
            .then((loaded) => {
                setDbRange(loaded);
                setRange([loaded.min, loaded.max]);
            })
            .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    }, []);

    const { visibleRows: visibleTreeRows, toggleCollapse, expandAll, collapseAll, reset: resetCollapse } = useTreeCollapse(
        treeRows,
    );
    const treeGridContext = useMemo<TreeGridContext>(() => ({ onToggle: toggleCollapse }), [toggleCollapse]);

    async function runLookup(
        currentRange: [number, number],
        currentSource: HvBomSource,
        currentView: HvBomView,
        currentInflation: InflationMethod,
        currentRate: number,
    ) {
        setLoading(true);
        setError(null);
        setFlatRows(null);
        setTreeRows(null);
        resetCollapse();
        const rate = currentInflation === "fixed-rate" ? currentRate : undefined;
        try {
            if (currentView === "tree") {
                setTreeRows(await getHvDbBomTree(currentRange[0], currentRange[1], currentSource, currentInflation, rate));
            } else {
                setFlatRows(await getHvDbBom(currentRange[0], currentRange[1], currentSource, currentInflation, rate));
            }
            setLastFetch({ range: currentRange, source: currentSource, view: currentView, inflation: currentInflation, rate });
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }

    const projectCount = useMemo(() => {
        const rows = flatRows ?? treeRows;
        if (!rows) {
            return 0;
        }
        return new Set(rows.map((row) => row.project)).size;
    }, [flatRows, treeRows]);

    const summary = useMemo(() => (flatRows ? summarize(flatRows) : null), [flatRows]);

    // Always export the full fetched array (flatRows/treeRows), never ag-grid's paginated page
    // or (for the tree) the collapse-filtered visibleTreeRows - "every single row" per the ask.
    async function handleExportFlat() {
        if (!flatRows || !lastFetch) {
            return;
        }
        setExporting(true);
        try {
            await exportToXlsx({
                filename: `hv_${lastFetch.source}_flat_HV${lastFetch.range[0]}-HV${lastFetch.range[1]}.xlsx`,
                sheetName: "Distinta flat",
                infoLines: buildInfoLines(lastFetch, flatRows.length),
                columns: FLAT_XLSX_COLUMNS,
                rows: flatRows,
            });
        } finally {
            setExporting(false);
        }
    }

    async function handleExportTree() {
        if (!treeRows || !lastFetch) {
            return;
        }
        setExporting(true);
        try {
            await exportToXlsx({
                filename: `hv_${lastFetch.source}_albero_HV${lastFetch.range[0]}-HV${lastFetch.range[1]}.xlsx`,
                sheetName: "Distinta albero",
                infoLines: buildInfoLines(lastFetch, treeRows.length),
                columns: TREE_XLSX_COLUMNS,
                rows: treeRows,
            });
        } finally {
            setExporting(false);
        }
    }

    return (
        <div className="hvr-view">
            <PageHeader title="HV - intervallo progetti" />
            <div className="hvr-body">
                <div className="hvr-controls">
                    {dbRange && range ? (
                        <HvSlider value={range} onChange={setRange} min={dbRange.min} max={dbRange.max} />
                    ) : (
                        <span className="hvr-caption">Caricamento intervallo progetti...</span>
                    )}
                    <div className="hvr-controls-row">
                        <SourceToggle value={source} onChange={setSource} />
                        <ViewToggle value={view} onChange={setView} />

                        <label className="hvr-inflation-field">
                            Correzione inflazione
                            <select value={inflation} onChange={(event) => setInflation(event.target.value as InflationMethod)}>
                                {INFLATION_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                        {option.label}
                                    </option>
                                ))}
                            </select>
                        </label>

                        {inflation === "fixed-rate" && (
                            <label className="hvr-inflation-field">
                                Tasso %/anno
                                <input
                                    type="number"
                                    step="0.1"
                                    value={ratePercent}
                                    onChange={(event) => setRatePercent(Number(event.target.value))}
                                    className="hvr-rate-input"
                                />
                            </label>
                        )}

                        <button
                            type="button"
                            onClick={() => range && runLookup(range, source, view, inflation, ratePercent)}
                            disabled={loading || !range}
                        >
                            {loading ? "Caricamento..." : "Carica"}
                        </button>
                    </div>
                    {(inflation === "istat-nic" || inflation === "istat-ppi-metal") && (
                        <p className="hvr-caption">
                            Richiede i valori dell'indice ISTAT in config/inflationIndices.json - finché non sono
                            popolati, "Prezzo corretto" resta vuoto.
                        </p>
                    )}
                </div>

                {error && <p className="hvr-error">Caricamento non riuscito: {error}</p>}

                {loading && <ChartSpinner height={300} />}

                {flatRows && summary && (
                    <>
                        <div className="hv-tree-actions" style={{ justifyContent: "flex-end" }}>
                            <button type="button" onClick={handleExportFlat} disabled={exporting}>
                                {exporting ? "Esportazione..." : "Esporta .xlsx"}
                            </button>
                        </div>
                        <div className="hvr-summary">
                            <div className="hvr-stat">
                                <span className="hvr-stat-label">Righe / progetti</span>
                                <span className="hvr-stat-value">
                                    {summary.totalRows.toLocaleString("it-IT")} / {projectCount.toLocaleString("it-IT")}
                                </span>
                            </div>
                            <div className="hvr-stat">
                                <span className="hvr-stat-label">Valore attuale (NIC)</span>
                                <span className="hvr-stat-value">
                                    {summary.presentValueNicTotal.toLocaleString("it-IT", { maximumFractionDigits: 2 })} EUR
                                </span>
                            </div>
                            <div className="hvr-stat">
                                <span className="hvr-stat-label">Valore attuale (PPI)</span>
                                <span className="hvr-stat-value">
                                    {summary.presentValuePpiTotal.toLocaleString("it-IT", { maximumFractionDigits: 2 })} EUR
                                </span>
                            </div>
                            <div className="hvr-stat">
                                <span className="hvr-stat-label">Parti senza costo</span>
                                <span className="hvr-stat-value">
                                    {summary.rowsWithoutCost.toLocaleString("it-IT")} (
                                    {summary.totalRows > 0
                                        ? (summary.rowsWithoutCost / summary.totalRows).toLocaleString("it-IT", {
                                              style: "percent",
                                              maximumFractionDigits: 1,
                                          })
                                        : "0%"}
                                    )
                                </span>
                            </div>
                        </div>
                        <div className="hvr-grid">
                            <AgGridReact<HvDbBomRow>
                                theme={themeQuartz}
                                rowData={flatRows}
                                getRowId={(params) => `${params.data.project}\u0000${params.data.code}`}
                                columnDefs={FLAT_COLUMN_DEFS}
                                defaultColDef={FLAT_DEFAULT_COL_DEF}
                                pagination
                                paginationPageSize={100}
                                paginationPageSizeSelector={[50, 100, 250, 500]}
                                enableCellTextSelection
                                ensureDomOrder
                            />
                        </div>
                    </>
                )}

                {treeRows && (
                    <>
                        <div className="hv-tree-toolbar">
                            <p className="hvr-caption">
                                {visibleTreeRows.length.toLocaleString("it-IT")} di {treeRows.length.toLocaleString("it-IT")}{" "}
                                righe su {projectCount.toLocaleString("it-IT")} progetti
                            </p>
                            <div className="hv-tree-actions">
                                <button type="button" onClick={expandAll}>
                                    Espandi tutto
                                </button>
                                <button type="button" onClick={collapseAll}>
                                    Comprimi tutto
                                </button>
                                <button type="button" onClick={handleExportTree} disabled={exporting}>
                                    {exporting ? "Esportazione..." : "Esporta .xlsx"}
                                </button>
                            </div>
                        </div>
                        <div className="hvr-grid">
                            <AgGridReact<DisplayTreeRow<HvDbBomTreeRow>>
                                theme={themeQuartz}
                                rowData={visibleTreeRows}
                                columnDefs={TREE_COLUMN_DEFS}
                                defaultColDef={TREE_DEFAULT_COL_DEF}
                                context={treeGridContext}
                                pagination
                                paginationPageSize={250}
                                paginationPageSizeSelector={[100, 250, 500, 1000]}
                                enableCellTextSelection
                                ensureDomOrder
                            />
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}
