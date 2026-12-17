import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { ChartSpinner } from "./ChartSpinner";
import "./ChartPane.css";

export interface ProjectTotal {
    project: string;
    total: number;
}

interface ProjectCostBarPaneProps {
    // Pre-aggregated by the caller (HvRangeView's totalsByProjectFlat/totalsByProjectTreeLeaves) -
    // this pane only ever renders one bar per project, regardless of whether the source was the
    // flat view's own rows or a tree view's leaf-only subset (summing a tree's non-leaf rows too
    // would double-count every assembly alongside its own children).
    data: ProjectTotal[];
    loading?: boolean;
}

function CustomTooltip({ active, payload }: { active?: boolean; payload?: Array<{ payload: ProjectTotal }> }) {
    if (!active || !payload || payload.length === 0) {
        return null;
    }
    const entry = payload[0]?.payload;
    if (!entry) {
        return null;
    }
    return (
        <div className="chart-tooltip">
            <span className="chart-tooltip-value">
                {entry.total.toLocaleString("it-IT", { maximumFractionDigits: 2 })} EUR
            </span>
            <span className="chart-tooltip-label">{entry.project}</span>
        </div>
    );
}

export function ProjectCostBarPane({ data, loading }: ProjectCostBarPaneProps) {
    return (
        <div className="chart-pane chart-pane-fill">
            <div className="chart-pane-header">
                <h2>Valore attuale (NIC) per progetto</h2>
                <span className="chart-pane-caption">{data.length.toLocaleString("it-IT")} progetti</span>
            </div>

            <div className="chart-pane-fill-chart">
                {loading ? (
                    <ChartSpinner height={280} />
                ) : (
                    <ResponsiveContainer width="100%" height={320}>
                        <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 48 }}>
                            <CartesianGrid vertical={false} stroke="var(--gridline)" />
                            <XAxis
                                dataKey="project"
                                angle={-45}
                                textAnchor="end"
                                height={60}
                                interval="preserveStartEnd"
                                tickLine={false}
                                axisLine={{ stroke: "var(--baseline)" }}
                                tick={{ fill: "var(--text-muted)", fontSize: 11 }}
                            />
                            <YAxis
                                tickFormatter={(value: number) => value.toLocaleString("it-IT", { notation: "compact" })}
                                label={{
                                    value: "EUR (NIC)",
                                    angle: -90,
                                    position: "insideLeft",
                                    fill: "var(--text-muted)",
                                    fontSize: 12,
                                }}
                                tickLine={false}
                                axisLine={{ stroke: "var(--baseline)" }}
                                tick={{ fill: "var(--text-muted)", fontSize: 12 }}
                            />
                            <Tooltip content={<CustomTooltip />} cursor={{ fill: "var(--gridline)" }} />
                            <Bar dataKey="total" fill="var(--series-1)" radius={[3, 3, 0, 0]} maxBarSize={28} />
                        </BarChart>
                    </ResponsiveContainer>
                )}
            </div>
        </div>
    );
}
