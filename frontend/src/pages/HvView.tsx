import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { AgGridReact } from "ag-grid-react";
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef } from "ag-grid-community";
import { PageHeader } from "../components/PageHeader";
import { ChartSpinner } from "../components/ChartSpinner";
import { TreeCodeCell, type TreeGridContext } from "../components/TreeCodeCell";
import { useTreeCollapse, type DisplayTreeRow } from "../hooks/useTreeCollapse";
import { getHvBom, getHvBomTree, getHvList } from "../api";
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

// Sorting/filtering a tree view would scatter children away from their parent row, so the tree
// grid disables both - indentation + the expand/collapse arrow (see TreeCodeCell) are the only
// things conveying the hierarchy, and that only makes sense in the original source order.
const TREE_DEFAULT_COL_DEF: ColDef<DisplayTreeRow<HvBomTreeLine>> = {
    sortable: false,
    filter: false,
    resizable: true,
};

const TREE_COLUMN_DEFS: ColDef<DisplayTreeRow<HvBomTreeLine>>[] = [
    { field: "code", headerName: "Codice", flex: 2, minWidth: 260, cellRenderer: TreeCodeCell },
    { field: "ownQuantity", headerName: "Quantità (nel padre)", flex: 1, minWidth: 170 },
    { field: "totalQuantity", headerName: "Quantità totale", flex: 1, minWidth: 140 },
];

const MAX_HV_OPTIONS_SHOWN = 200;

// Text input + filtered dropdown over the full list of known HV project codes: typing narrows
// the list to codes containing the typed text, and a click/Enter on an option fills the input
// with it. Kept as a plain filtered <ul> rather than <datalist> since <datalist> can't be styled
// consistently across browsers and doesn't expose keyboard-highlight state.
function HvCodePicker({
    value,
    onChange,
    options,
}: {
    value: string;
    onChange: (value: string) => void;
    options: string[];
}) {
    const [open, setOpen] = useState(false);
    const [highlighted, setHighlighted] = useState(0);
    const containerRef = useRef<HTMLDivElement>(null);

    const filtered = useMemo(() => {
        const query = value.trim().toUpperCase();
        const matches = query ? options.filter((option) => option.includes(query)) : options;
        return matches.slice(0, MAX_HV_OPTIONS_SHOWN);
    }, [value, options]);

    useEffect(() => {
        function handlePointerDown(event: MouseEvent) {
            if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
                setOpen(false);
            }
        }
        document.addEventListener("mousedown", handlePointerDown);
        return () => document.removeEventListener("mousedown", handlePointerDown);
    }, []);

    function selectOption(option: string) {
        onChange(option);
        setOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
        if (event.key === "ArrowDown") {
            event.preventDefault();
            setOpen(true);
            setHighlighted((current) => Math.min(current + 1, filtered.length - 1));
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setHighlighted((current) => Math.max(current - 1, 0));
        } else if (event.key === "Enter") {
            if (open && filtered[highlighted]) {
                event.preventDefault();
                selectOption(filtered[highlighted]!);
            }
        } else if (event.key === "Escape") {
            setOpen(false);
        }
    }

    return (
        <div className="hv-picker" ref={containerRef}>
            <input
                type="text"
                placeholder="es. HV09250"
                value={value}
                onChange={(event) => {
                    onChange(event.target.value);
                    setOpen(true);
                    setHighlighted(0);
                }}
                onFocus={() => setOpen(true)}
                onKeyDown={handleKeyDown}
                role="combobox"
                aria-expanded={open}
                aria-autocomplete="list"
                autoComplete="off"
            />
            {open && filtered.length > 0 && (
                <ul className="hv-picker-list" role="listbox">
                    {filtered.map((option, index) => (
                        <li
                            key={option}
                            role="option"
                            aria-selected={index === highlighted}
                            className={
                                index === highlighted ? "hv-picker-option hv-picker-option-active" : "hv-picker-option"
                            }
                            onMouseDown={(event) => {
                                event.preventDefault();
                                selectOption(option);
                            }}
                            onMouseEnter={() => setHighlighted(index)}
                        >
                            {option}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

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
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [hvOptions, setHvOptions] = useState<string[]>([]);

    useEffect(() => {
        getHvList()
            .then(setHvOptions)
            .catch((err) => console.error("[HvView] failed to load HV project list", err));
    }, []);

    async function runLookup(projectCode: string, bomSource: HvBomSource, bomView: HvBomView) {
        setLoading(true);
        setError(null);
        setFlatRows(null);
        setTreeRows(null);
        resetCollapse();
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

    const { visibleRows: visibleTreeRows, toggleCollapse, expandAll, collapseAll, reset: resetCollapse } = useTreeCollapse(
        treeRows,
    );

    const treeGridContext = useMemo<TreeGridContext>(() => ({ onToggle: toggleCollapse }), [toggleCollapse]);

    return (
        <div className="hv-view">
            <PageHeader title="HV" />
            <div className="hv-body">
                <form className="hv-form" onSubmit={handleSubmit}>
                    <label>
                        Codice progetto
                        <HvCodePicker value={code} onChange={setCode} options={hvOptions} />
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
                            <AgGridReact<DisplayTreeRow<HvBomTreeLine>>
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
