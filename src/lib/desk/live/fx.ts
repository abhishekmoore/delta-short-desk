/**
 * Delta Exchange India user guide example only.
 * Live sizing, mark PnL, and wallet conversion do not import this module.
 * A live INR-per-USD rate is accepted only from SHORTLINE_INR_PER_USD.
 * This constant is not a market FX print and it is not a live default.
 *
 * Guide example: a deposit of INR 15,000 is shown as 176.47 USD (15,000 / 85).
 */
export const DELTA_INDIA_INR_PER_USD = 85;

export function inrFromUsd(usd: number): number {
  return usd * DELTA_INDIA_INR_PER_USD;
}

export function usdFromInr(inr: number): number {
  return inr / DELTA_INDIA_INR_PER_USD;
}
