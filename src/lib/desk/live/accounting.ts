/**
 * INR exposure for Delta Exchange India.
 *
 * Public sources re-read 2026-12-09. No authenticated order was sent.
 * - Swagger host api.india.delta.exchange, base /v2.
 *   Wallet.asset_symbol is a string. Wallet.balance is "Total wallet balance"
 *   and does not say it includes unrealized PnL.
 *   Transaction.amount is a signed credit/debit. Transaction.asset_symbol is
 *   typed as integer in that file, which contradicts the wallet field, so a
 *   non-string symbol is not a currency.
 *   Position.realized_pnl is "Net realized pnl since the position was opened".
 *   Position.unrealized_pnl is "Unrealized pnl on the open position, marked to
 *   the current mark price". realized_funding, realized_cashflow,
 *   unrealized_cashflow, and realized_holding_cost are also unlabeled.
 *   None of those descriptions name INR or USD.
 * - GET /v2/products/BTCUSD on that host, same day, no API key:
 *   contract_type perpetual_futures, notional_type vanilla,
 *   quoting_asset USD, settling_asset USD, contract_value 0.001.
 *   The swagger file has no USDINR or live FX endpoint.
 *
 * A USD-settled mark is converted only with the operator rate.
 * An INR-settled mark is already rupees and is not converted.
 * Unknown currency, a missing rate, or an unlabeled position field fails closed.
 * Position PnL is never added, and it is never treated as zero.
 */

export type ContractCurrency = "USD" | "INR";

export function contractCurrency(quotingAsset: string | null | undefined, settlingAsset: string | null | undefined): ContractCurrency | null {
  const quoting = (quotingAsset ?? "").trim().toUpperCase();
  const settling = (settlingAsset ?? "").trim().toUpperCase();
  if (!quoting || !settling || quoting !== settling) return null;
  if (quoting === "USD" || quoting === "INR") return quoting;
  return null;
}

/**
 * Open mark PnL in INR. Position realized_pnl and unrealized_pnl are accepted
 * only so a caller can prove they were not added. They do not change the result.
 */
export function inrMarkPnl(input: {
  size: number;
  contractValue: number | null;
  entry: number | null;
  mark: number | null;
  quotingAsset: string | null;
  settlingAsset: string | null;
  inrPerUsd: number | null;
  positionRealizedPnl: number | null;
  positionUnrealizedPnl: number | null;
}): { inr: number | null; positionPnlAdded: false; reason: string | null } {
  void input.positionRealizedPnl;
  void input.positionUnrealizedPnl;
  if (!Number.isFinite(input.size) || input.size === 0) {
    return { inr: 0, positionPnlAdded: false, reason: null };
  }
  const currency = contractCurrency(input.quotingAsset, input.settlingAsset);
  if (!currency) {
    return {
      inr: null,
      positionPnlAdded: false,
      reason: "Contract quoting and settling assets do not identify USD or INR. Position pnl fields were not added. No new entry.",
    };
  }
  const rate = currency === "INR" ? 1 : input.inrPerUsd;
  if (rate == null || !Number.isFinite(rate) || !(rate > 0)) {
    return {
      inr: null,
      positionPnlAdded: false,
      reason: "USD mark PnL has no operator INR rate. No live FX print was invented. Position pnl fields were not added. No new entry.",
    };
  }
  if (input.contractValue == null || !(input.contractValue > 0)) {
    return { inr: null, positionPnlAdded: false, reason: "Contract value is missing. Position pnl fields were not added. No new entry." };
  }
  if (input.entry == null || !(input.entry > 0) || input.mark == null || !(input.mark > 0)) {
    return { inr: null, positionPnlAdded: false, reason: "Entry or mark is missing. Position pnl fields were not added. No new entry." };
  }
  return {
    inr: input.size * input.contractValue * (input.mark - input.entry) * rate,
    positionPnlAdded: false,
    reason: null,
  };
}
