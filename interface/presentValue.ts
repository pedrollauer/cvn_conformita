import { adjustForInflation } from "../inflationIndex";

// Legacy euro-area currencies' conversion to EUR was permanently fixed by EU regulation when
// each country joined (never a market rate, never changes) - mirrors frontend/src/pages/
// HvRangeView.tsx's FIXED_EUR_RATES. 1 EUR = 1936.27 ITL is Italy's fixed rate.
const FIXED_EUR_RATES: Record<string, number> = {
    ITL: 1936.27,
};

// Frankfurter (https://www.frankfurter.app) - a free, no-API-key exchange rate service backed by
// the European Central Bank's own daily reference rates. Base currency defaults to EUR, so
// `rates[CCY]` is "how many units of CCY is 1 EUR worth" - dividing a CCY amount by it converts
// to EUR.
const FRANKFURTER_URL = "https://api.frankfurter.app/latest";

export interface EurRates {
    date: string;
    rates: Record<string, number>;
}

export async function fetchEurRates(): Promise<EurRates> {
    const res = await fetch(FRANKFURTER_URL);
    if (!res.ok) {
        throw new Error(`exchange rate API returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as { date: string; rates: Record<string, number> };
    return { date: data.date, rates: data.rates };
}

/** Converts `amount` (in `currency`) to EUR - a fixed legacy rate for currencies like ITL, a live
 * ECB rate (from `eurRates`) for anything else, or null when `currency` is neither EUR nor a
 * currency we have a rate for (so the caller can leave the present value unset rather than show a
 * wrong number). */
export function convertToEur(amount: number, currency: string, eurRates: Record<string, number>): number | null {
    const normalized = currency.trim().toUpperCase();
    if (normalized === "EUR") {
        return amount;
    }
    const fixedRate = FIXED_EUR_RATES[normalized];
    if (fixedRate !== undefined) {
        return amount / fixedRate;
    }
    const liveRate = eurRates[normalized];
    if (liveRate !== undefined) {
        return amount / liveRate;
    }
    return null;
}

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
export function computePresentValues(input: PresentValueInput, eurRates: Record<string, number>): PresentValues {
    if (input.price === null || input.currency === null || input.date === null) {
        return { presentValueNic: null, presentValuePpi: null };
    }
    const eurPrice = convertToEur(input.price, input.currency, eurRates);
    if (eurPrice === null) {
        return { presentValueNic: null, presentValuePpi: null };
    }
    return {
        presentValueNic: adjustForInflation(eurPrice, input.date, { method: "istat-nic" }),
        presentValuePpi: adjustForInflation(eurPrice, input.date, { method: "istat-ppi-metal" }),
    };
}
