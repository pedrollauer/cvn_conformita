import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { AgGridReact } from "ag-grid-react";
import { AllCommunityModule, ModuleRegistry, themeQuartz, type ColDef } from "ag-grid-community";
import { PageHeader } from "../components/PageHeader";
import { ChartSpinner } from "../components/ChartSpinner";
import { compareBom, getDistintaConfigurations } from "../api";
import type { BomCompareRow } from "../types";
import "./DistintaBomView.css";

const DEFAULT_CONFIGURATION = "Default";

// PDM's "@" sentinel means "the file's active configuration" rather than a real named one - label
// it so it doesn't look like a typo'd configuration name in the dropdown.
function configurationLabel(name: string): string {
    return name === "@" ? "@ (configurazione attiva)" : name;
}

ModuleRegistry.registerModules([AllCommunityModule]);

const DEFAULT_COL_DEF: ColDef<BomCompareRow> = {
    sortable: true,
    filter: true,
    resizable: true,
};

const COLUMN_DEFS: ColDef<BomCompareRow>[] = [
    { field: "code", headerName: "Codice", flex: 2, minWidth: 180, filter: "agTextColumnFilter" },
    { field: "pdmQuantity", headerName: "Quantità PDM", flex: 1, minWidth: 140, filter: "agNumberColumnFilter" },
    { field: "lnQuantity", headerName: "Quantità LN", flex: 1, minWidth: 140, filter: "agNumberColumnFilter" },
    {
        field: "mismatch",
        headerName: "Discrepanza",
        flex: 1,
        minWidth: 130,
        valueFormatter: ({ value }) => (value ? "Sì" : "No"),
        sort: "desc",
        sortIndex: 0,
    },
];

export function DistintaBomView() {
    const [searchParams] = useSearchParams();
    const [code, setCode] = useState(() => searchParams.get("code") ?? "");
    const [rows, setRows] = useState<BomCompareRow[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const [configurations, setConfigurations] = useState<string[] | null>(null);
    const [configuration, setConfiguration] = useState(DEFAULT_CONFIGURATION);
    const [configsLoading, setConfigsLoading] = useState(false);
    const [configsError, setConfigsError] = useState<string | null>(null);

    async function runCompare(partCode: string, partConfiguration: string) {
        setLoading(true);
        setError(null);
        setRows(null);
        try {
            setRows(await compareBom(partCode, partConfiguration));
        } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
        } finally {
            setLoading(false);
        }
    }

    // Lists the configurations PDM actually has for the current code and picks a sensible
    // default: "Default" if present, otherwise the first real (non-"@") one, otherwise whatever's
    // first. Separate from running the comparison - the user reviews/changes the selection before
    // pressing "Confronta".
    async function loadConfigurations(partCode: string) {
        setConfigsLoading(true);
        setConfigsError(null);
        try {
            const list = await getDistintaConfigurations(partCode);
            setConfigurations(list);
            const preferred = list.includes(DEFAULT_CONFIGURATION)
                ? DEFAULT_CONFIGURATION
                : (list.find((name) => name !== "@") ?? list[0] ?? DEFAULT_CONFIGURATION);
            setConfiguration(preferred);
        } catch (err) {
            setConfigsError(err instanceof Error ? err.message : String(err));
        } finally {
            setConfigsLoading(false);
        }
    }

    // Arriving from the Checkin page's "Distinta" button (?code=...) - prefill and run right
    // away (with the default configuration) instead of making the user retype the code and press
    // Confronta again.
    useEffect(() => {
        const paramCode = searchParams.get("code");
        if (!paramCode) {
            return;
        }
        setCode(paramCode);
        runCompare(paramCode, DEFAULT_CONFIGURATION);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [searchParams.get("code")]);

    function handleCodeChange(value: string) {
        setCode(value);
        // A different code invalidates whatever configuration list/selection was loaded for the
        // previous one.
        setConfigurations(null);
        setConfigsError(null);
        setConfiguration(DEFAULT_CONFIGURATION);
    }

    function handleLoadConfigurations() {
        const trimmed = code.trim();
        if (!trimmed) {
            return;
        }
        loadConfigurations(trimmed);
    }

    function handleSubmit(event: FormEvent) {
        event.preventDefault();
        const trimmed = code.trim();
        if (!trimmed) {
            return;
        }
        runCompare(trimmed, configuration);
    }

    const mismatchCount = rows?.filter((row) => row.mismatch).length ?? 0;

    return (
        <div className="distinta-bom-view">
            <PageHeader title="Distinta" />
            <div className="distinta-bom-body">
                <form className="distinta-bom-form" onSubmit={handleSubmit}>
                    <label>
                        Codice parte
                        <input
                            type="text"
                            placeholder="es. 290074216187"
                            value={code}
                            onChange={(event) => handleCodeChange(event.target.value)}
                        />
                    </label>

                    <label>
                        Configurazione
                        <div className="distinta-bom-config">
                            <select
                                value={configuration}
                                onChange={(event) => setConfiguration(event.target.value)}
                                disabled={!configurations}
                            >
                                {(configurations ?? [DEFAULT_CONFIGURATION]).map((name) => (
                                    <option key={name} value={name}>
                                        {configurationLabel(name)}
                                    </option>
                                ))}
                            </select>
                            <button
                                type="button"
                                onClick={handleLoadConfigurations}
                                disabled={configsLoading || !code.trim()}
                            >
                                {configsLoading ? "..." : "Configurazioni"}
                            </button>
                        </div>
                    </label>

                    <button type="submit" disabled={loading || !code.trim()}>
                        {loading ? "Confronto in corso..." : "Confronta"}
                    </button>
                </form>

                {configsError && (
                    <p className="distinta-bom-error">Caricamento configurazioni non riuscito: {configsError}</p>
                )}

                {error && <p className="distinta-bom-error">Confronto non riuscito: {error}</p>}

                {loading && <ChartSpinner height={300} />}

                {rows && (
                    <>
                        <p className="distinta-bom-caption">
                            {rows.length.toLocaleString("it-IT")} componenti, {mismatchCount.toLocaleString("it-IT")} discrepanz
                            {mismatchCount === 1 ? "ia" : "ie"}
                        </p>
                        <div className="distinta-bom-grid">
                            <AgGridReact<BomCompareRow>
                                theme={themeQuartz}
                                rowData={rows}
                                getRowId={(params) => params.data.code}
                                columnDefs={COLUMN_DEFS}
                                defaultColDef={DEFAULT_COL_DEF}
                                rowClassRules={{ "distinta-bom-mismatch": ({ data }) => data?.mismatch === true }}
                                pagination
                                paginationPageSize={100}
                                paginationPageSizeSelector={[50, 100, 250, 500]}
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
