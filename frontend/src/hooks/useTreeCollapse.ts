import { useCallback, useMemo, useState } from "react";

export interface TreeNodeBase {
    level: number;
}

// Rows as displayed in a tree grid - the raw row plus bookkeeping computed here: `index` is this
// row's position in the full (uncollapsed) list, used as a stable collapse-state key since a
// tree row's own identity (e.g. `code`) can repeat at different tree positions; `hasChildren`/
// `isCollapsed` drive whether and how a toggle arrow renders (see TreeCodeCell).
export type DisplayTreeRow<T extends TreeNodeBase> = T & {
    index: number;
    hasChildren: boolean;
    isCollapsed: boolean;
};

/**
 * Turns a flat, pre-order BOM tree (every row has a `level`, parent immediately followed by its
 * children) into the subset of rows actually visible given which ones are collapsed, plus the
 * toggle handlers a tree grid needs. Shared by HvView's single-project tree and HvRangeView's
 * multi-project one - same shape, different columns.
 */
export function useTreeCollapse<T extends TreeNodeBase>(rows: T[] | null) {
    const [collapsed, setCollapsed] = useState<Set<number>>(new Set());

    // Every row annotated with whether it has children, independent of collapse state.
    type AnnotatedRow = Omit<DisplayTreeRow<T>, "isCollapsed">;
    const annotatedRows = useMemo<AnnotatedRow[]>(() => {
        if (!rows) {
            return [];
        }
        return rows.map(
            (row, index) =>
                ({
                    ...row,
                    index,
                    hasChildren: index + 1 < rows.length && rows[index + 1]!.level > row.level,
                }) as AnnotatedRow,
        );
    }, [rows]);

    // The subset of rows actually shown: a row is hidden while it sits below a collapsed
    // ancestor. Single pass over the (already-ordered) tree - once a collapsed row with children
    // is hit, everything deeper than its level is skipped until the level returns to its own or
    // shallower.
    const visibleRows = useMemo<DisplayTreeRow<T>[]>(() => {
        const result: DisplayTreeRow<T>[] = [];
        let hideBelowLevel: number | null = null;
        for (const row of annotatedRows) {
            if (hideBelowLevel !== null) {
                if (row.level > hideBelowLevel) {
                    continue;
                }
                hideBelowLevel = null;
            }
            const isCollapsed = collapsed.has(row.index);
            result.push({ ...row, isCollapsed } as DisplayTreeRow<T>);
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
    // Same as expandAll, but meant for "a new tree just replaced the old one" rather than a user
    // action - callers reset collapse state before/while fetching new rows so stale indices from
    // the previous tree don't carry over and hide the wrong rows.
    const reset = expandAll;

    return { visibleRows, toggleCollapse, expandAll, collapseAll, reset };
}
