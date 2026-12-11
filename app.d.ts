export interface BomCompareRow {
    code: string;
    pdmQuantity: number | null;
    lnQuantity: number | null;
    mismatch: boolean;
}
export interface HvBomLine {
    code: string;
    quantity: number;
}
export interface HvBomTreeLine {
    level: number;
    code: string;
    ownQuantity: number;
    totalQuantity: number;
}
//# sourceMappingURL=app.d.ts.map