/**
 * Delta Exchange India user guide, USD-INR Rate:
 * https://guides.delta.exchange/delta-exchange-india-user-guide/account-setup/usd-inr-rate
 *
 * Contracts are notionally quoted in USD. The platform rate is fixed at
 * 1 USD = 85 INR. Balances stay in INR. This is not a market FX print and
 * it is not BTC_INR/BTCUSD or ETH_INR/ETHUSD.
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
