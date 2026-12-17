export type InflationMethod = "none" | "fixed-rate" | "istat-nic" | "istat-ppi-metal";
export interface InflationOptions {
    method: InflationMethod;
    /** Only used by "fixed-rate" - annual percentage, e.g. 3 for 3%/year, compounded over the
     * time between the purchase order's date and today. */
    annualRatePercent?: number;
}
/**
 * Scales `price` (as of `orderDateIso`) to today's equivalent value under `options.method`.
 * Returns null when the method needs index data a row doesn't have (an empty/incomplete table
 * for the chosen method) - callers should show that as "no correction available", not silently
 * fall back to the unadjusted price, since that would look like a real (zero-inflation) answer.
 */
export declare function adjustForInflation(price: number, orderDateIso: string, options: InflationOptions): number | null;
//# sourceMappingURL=inflationIndex.d.ts.map