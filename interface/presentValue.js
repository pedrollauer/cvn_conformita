"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchEurRates = fetchEurRates;
exports.convertToEur = convertToEur;
exports.computePresentValues = computePresentValues;
const inflationIndex_1 = require("../inflationIndex");
// Legacy euro-area currencies' conversion to EUR was permanently fixed by EU regulation when
// each country joined (never a market rate, never changes) - mirrors frontend/src/pages/
// HvRangeView.tsx's FIXED_EUR_RATES. 1 EUR = 1936.27 ITL is Italy's fixed rate.
const FIXED_EUR_RATES = {
    ITL: 1936.27,
};
// Frankfurter (https://www.frankfurter.app) - a free, no-API-key exchange rate service backed by
// the European Central Bank's own daily reference rates. Base currency defaults to EUR, so
// `rates[CCY]` is "how many units of CCY is 1 EUR worth" - dividing a CCY amount by it converts
// to EUR.
const FRANKFURTER_URL = "https://api.frankfurter.app/latest";
async function fetchEurRates() {
    const res = await fetch(FRANKFURTER_URL);
    if (!res.ok) {
        throw new Error(`exchange rate API returned HTTP ${res.status}`);
    }
    const data = (await res.json());
    return { date: data.date, rates: data.rates };
}
/** Converts `amount` (in `currency`) to EUR - a fixed legacy rate for currencies like ITL, a live
 * ECB rate (from `eurRates`) for anything else, or null when `currency` is neither EUR nor a
 * currency we have a rate for (so the caller can leave the present value unset rather than show a
 * wrong number). */
function convertToEur(amount, currency, eurRates) {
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
/** Today's EUR-denominated equivalent of `input.price`, corrected for inflation under ISTAT's
 * NIC (consumer prices) and PPI-metalmeccanico (producer prices, metal/machinery sector) indices
 * respectively - null for either when the row has no price/currency/date to work from, the
 * currency can't be converted to EUR, or (see adjustForInflation) the relevant index table has no
 * data covering that month yet. */
function computePresentValues(input, eurRates) {
    if (input.price === null || input.currency === null || input.date === null) {
        return { presentValueNic: null, presentValuePpi: null };
    }
    const eurPrice = convertToEur(input.price, input.currency, eurRates);
    if (eurPrice === null) {
        return { presentValueNic: null, presentValuePpi: null };
    }
    return {
        presentValueNic: (0, inflationIndex_1.adjustForInflation)(eurPrice, input.date, { method: "istat-nic" }),
        presentValuePpi: (0, inflationIndex_1.adjustForInflation)(eurPrice, input.date, { method: "istat-ppi-metal" }),
    };
}
//# sourceMappingURL=presentValue.js.map