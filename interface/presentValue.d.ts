export interface EurRates {
    date: string;
    rates: Record<string, number>;
}
export declare function fetchEurRates(): Promise<EurRates>;
/** Converts `amount` (in `currency`) to EUR - a fixed legacy rate for currencies like ITL, a live
 * ECB rate (from `eurRates`) for anything else, or null when `currency` is neither EUR nor a
 * currency we have a rate for (so the caller can leave the present value unset rather than show a
 * wrong number). */
export declare function convertToEur(amount: number, currency: string, eurRates: Record<string, number>): number | null;
export interface PresentValueInput {
    price: number | null;
    currency: string | null;
    /** ISO 8601 reference date (purchase date or estimate date) the inflation correction scales
     * `price` from - required for a present value even though the EUR conversion itself doesn't
     * need it (conversion always uses today's live rate, not a historical one). */
    date: string | null;
}
export interface PresentValues {
    presentValueNic: number | null;
    presentValuePpi: number | null;
}
/** Today's EUR-denominated equivalent of `input.price`, corrected for inflation under ISTAT's
 * NIC (consumer prices) and PPI-metalmeccanico (producer prices, metal/machinery sector) indices
 * respectively - null for either when the row has no price/currency/date to work from, the
 * currency can't be converted to EUR, or (see adjustForInflation) the relevant index table has no
 * data covering that month yet. */
export declare function computePresentValues(input: PresentValueInput, eurRates: Record<string, number>): PresentValues;
//# sourceMappingURL=presentValue.d.ts.map