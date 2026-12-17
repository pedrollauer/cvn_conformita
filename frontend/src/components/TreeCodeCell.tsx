import type { ReactNode } from "react";
import type { ICellRendererParams } from "ag-grid-community";
import type { DisplayTreeRow, TreeNodeBase } from "../hooks/useTreeCollapse";
import "./TreeCodeCell.css";

export interface TreeGridContext {
    onToggle: (index: number) => void;
}

interface CodeRow extends TreeNodeBase {
    code: string;
}

/** Indented code cell with an expand/collapse arrow for a tree grid row - shared by HvView's
 * single-project tree and HvRangeView's multi-project one. */
export function TreeCodeCell<T extends CodeRow>(
    params: ICellRendererParams<DisplayTreeRow<T>, string> & { context?: TreeGridContext },
): ReactNode {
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
