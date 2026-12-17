import { type HvDbRow, type HvDbTreeRow } from "./interface/hv_db";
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
export interface HvDbBomRow extends HvDbRow {
    /** Today's equivalent of lastPurchaseUnitPrice under the request's `inflation` method, or
     * null when no correction was requested, the row has no price/purchase date to adjust from,
     * or (for the ISTAT methods) config/inflationIndices.json has no index data covering the
     * relevant months yet - see inflationIndex.ts. Computed fresh per request, not stored in
     * hv.db, so it's always "as of now" rather than "as of the last rebuild". */
    inflationAdjustedPrice: number | null;
}
export interface HvDbBomTreeRow extends HvDbTreeRow {
    /** Same meaning as HvDbBomRow's inflationAdjustedPrice, applied to this row's unitPrice
     * (whether that's a direct LN purchase price or buildHvDb.ts's rolled-up assembly cost). */
    inflationAdjustedPrice: number | null;
}
//# sourceMappingURL=app.d.ts.map