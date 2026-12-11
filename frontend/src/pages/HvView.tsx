import { useCallback, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { AgGridReact } from "ag-grid-react";
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef, type ICellRendererParams } from "ag-grid-community";
import { PageHeader } from "../components/PageHeader";
import { ChartSpinner } from "../components/ChartSpinner";
import { getHvBom, getHvBomTree } from "../api";
import type { HvBomLine, HvBomTreeLine, HvBomSource, HvBomView } from "../types";
import "./HvView.css";

ModuleRegistry.registerModules([AllCommunityModule]);

const FLAT_DEFAULT_COL_DEF: ColDef<HvBomLine> = {
    sortable: true,
    filter: true,
    resizable: true,
};

const FLAT_COLUMN_DEFS: ColDef<HvBomLine>[] = [
    { field: "code", headerName: "Codice", flex: 2, minWidth: 180, filter: "agTextColumnFilter" },
    { field: "quantity", headerName: "Quantità", flex: 1, minWidth: 140, filter: "agNumberColumnFilter" },
];

// Rows as displayed in the tree grid - the backend's HvBomTreeLine plus bookkeeping computed on
// the frontend: `index` is this row's position in the full (uncollapsed) tree, used as a stable
// collapse-state key since `code` alone can repeat at different tree positions; `hasChildren`/
// `isCollapsed` drive whether and how the toggle arrow renders.
interface DisplayTreeRow extends HvBomTreeLine {
    index: number;
    hasChildren: boolean;
    isCollapsed: boolean;
}

interface TreeGridContext {
    onToggle: (index: number) => void;
}

// Sorting/filtering a tree view would scatter children away from their parent row, so the tree
// grid disables both - indentation + the expand/collapse arrow (see TreeCodeCell) are the only
// things conveying the hierarchy, and that only makes sense in the original source order.
const TREE_DEFAULT_COL_DEF: ColDef<DisplayTreeRow> = {
    sortable: false,
    filter: false,
    resizable: true,
};

function TreeCodeCell(params: ICellRendererParams<DisplayTreeRow, string> & { context?: TreeGridContext }): ReactNode {
    const data = params.data;
    if (!data) {
        return null;
    }
    return (
        <span className="hv-tree-cell" style={{ paddingLeft: `${data.level * 1.15}rem` }}>
            {data.hasChildren ? (
                <button
                    type="button"
                    className="hv-tree-toggle"
                    onClick={() => params.context?.onToggle(data.index)}
                    aria-label={data.isCollapsed ? "Espandi" : "Comprimi"}
                >
                    {data.isCollapsed ? "▸" : "▾"}
                </button>
            ) : (
                <span className="hv-tree-toggle-spacer" />
            )}
            <span>{data.code}</span>
        </span>
    );
}

const TREE_COLUMN_DEFS: ColDef<DisplayTreeRow>[] = [
    { field: "code", headerName: "Codice", flex: 2, minWidth: 260, cellRenderer: TreeCodeCell },
    { field: "ownQuantity", headerName: "Quantità (nel padre)", flex: 1, minWidth: 170 },
    { field: "totalQuantity", headerName: "Quantità totale", flex: 1, minWidth: 140 },
];

function SegmentedToggle<T extends string>({
    name,
    value,
    options,
    onChange,
}: {
    name: string;
    value: T;
    options: { value: T; label: string }[];
    onChange: (value: T) => void;
}) {
    return (
        <div className="hv-toggle" role="radiogroup">
            {options.map((option) => (
                <label key={option.value} className="hv-toggle-option">
                    <input
                        type="radio"
                        name={name}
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

export function HvView() {
    const [code, setCode] = useState("");
    const [source, setSource] = useState<HvBomSource>("pdm");
    const [view, setView] = useState<HvBomView>("tree");
    const [flatRows, setFlatRows] = useState<HvBomLine[] | null>(null);
    const [treeRows, setTreeRows] = useState<HvBomTreeLine[] | null>(null);
    const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    async function runLookup(projectCode: string, bomSource: HvBomSource, bomView: HvBomView) {
        setLoading(true);
        setError(null);
        setFlatRows(null);
        setTreeRows(null);
        setCollapsed(new Set());
        try {
            if (bomView === "tree") {
                setTreeRows(await getHvBomTree(projectCode, bomSource));
            } else {
                setFlatRows(await getHvBom(projectCode, bomSource));
            }
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }

    function handleSubmit(event: FormEvent) {
        event.preventDefault();
        const trimmed = code.trim();
        if (!trimmed) {
            return;
        }
        runLookup(trimmed, source, view);
    }

    // Every row annotated with whether it has children, independent of collapse state.
    const annotatedRows = useMemo<Omit<DisplayTreeRow, "isCollapsed">[]>(() => {
        if (!treeRows) {
            return [];
        }
        return treeRows.map((row, index) => ({
            ...row,
            index,
            hasChildren: index + 1 < treeRows.length && treeRows[index + 1]!.level > row.level,
        }));
    }, [treeRows]);

    // The subset of rows actually shown: a row is hidden while it sits below a collapsed ancestor.
    // Single pass over the (already-ordered) tree - once a collapsed row with children is hit,
    // everything deeper than its level is skipped until the level returns to its own or shallower.
    const visibleTreeRows = useMemo<DisplayTreeRow[]>(() => {
        const result: DisplayTreeRow[] = [];
        let hideBelowLevel: number | null = null;
        for (const row of annotatedRows) {
            if (hideBelowLevel !== null) {
                if (row.level > hideBelowLevel) {
                    continue;
                }
                hideBelowLevel = null;
            }
            const isCollapsed = collapsed.has(row.index);
            result.push({ ...row, isCollapsed });
            if (row.hasChildren && isCollapsed) {
                hideBelowLevel = row.level;
            }
        }
        return result;
    }, [annotatedRows, collapsed]);

    const toggleCollapse = useCallback((index: number) => {
        setCollapsed((prev) => {
            const next = new Set(prev);
            if (next.has(index)) {
                next.delete(index);
            } else {
                next.add(index);
            }
            return next;
        });
    }, []);

    const expandAll = useCallback(() => setCollapsed(new Set()), []);
    const collapseAll = useCallback(() => {
        setCollapsed(new Set(annotatedRows.filter((row) => row.hasChildren).map((row) => row.index)));
    }, [annotatedRows]);

    const treeGridContext = useMemo<TreeGridContext>(() => ({ onToggle: toggleCollapse }), [toggleCollapse]);

    return (
        <div className="hv-view">
            <PageHeader title="HV" />
            <div className="hv-body">
                <form className="hv-form" onSubmit={handleSubmit}>
                    <label>
                        Codice progetto
                        <input
                            type="text"
                            placeholder="es. HV09250"
                            value={code}
                            onChange={(event) => setCode(event.target.value)}
                        />
                    </label>

                    <SegmentedToggle
                        name="hv-source"
                        value={source}
                        onChange={setSource}
                        options={[
                            { value: "pdm", label: "PDM" },
                            { value: "ln", label: "LN" },
                        ]}
                    />

                    <SegmentedToggle
                        name="hv-view"
                        value={view}
                        onChange={setView}
                        options={[
                            { value: "tree", label: "Albero" },
                            { value: "flat", label: "Flat" },
                        ]}
                    />

                    <button type="submit" disabled={loading || !code.trim()}>
                        {loading ? "Ricerca in corso..." : "Cerca"}
                    </button>
                </form>

                {error && <p className="hv-error">Ricerca non riuscita: {error}</p>}

                {loading && <ChartSpinner height={300} />}

                {flatRows && (
                    <>
                        <p className="hv-caption">{flatRows.length.toLocaleString("it-IT")} componenti</p>
                        <div className="hv-grid">
                            <AgGridReact<HvBomLine>
                                theme={themeQuartz}
                                rowData={flatRows}
                                getRowId={(params) => params.data.code}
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
                            <p className="hv-caption">
                                {visibleTreeRows.length.toLocaleString("it-IT")} di {treeRows.length.toLocaleString("it-IT")} righe
                            </p>
                            <div className="hv-tree-actions">
                                <button type="button" onClick={expandAll}>
                                    Espandi tutto
                                </button>
                                <button type="button" onClick={collapseAll}>
                                    Comprimi tutto
                                </button>
                            </div>
                        </div>
                        <div className="hv-grid">
                            <AgGridReact<DisplayTreeRow>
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
