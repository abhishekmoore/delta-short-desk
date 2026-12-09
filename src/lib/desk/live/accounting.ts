/**
 * INR exposure for Delta Exchange India.
 *
 * Public sources re-read 2026-12-09. No authenticated wallet, position, or
 * order was read. No testnet order was sent.
 * - Swagger https://docs.delta.exchange/api/swagger_v2.json
 *   host api.india.delta.exchange, base /v2.
 *   Wallet.asset_symbol is a string. Wallet.balance is "Total wallet balance"
 *   and does not say it includes unrealized PnL.
 *   Transaction.amount is a signed credit/debit. Transaction.asset_symbol is
 *   typed as integer in that file and in the HTML docs Transaction table.
 *   A non-string symbol is not a currency.
 *   Position.realized_pnl, unrealized_pnl, realized_funding, realized_cashflow,
 *   unrealized_cashflow, and realized_holding_cost do not name INR or USD.
 * - GET https://api.india.delta.exchange/v2/products/BTCUSD, no API key:
 *   id 27, perpetual_futures, vanilla, contract_value 0.001,
 *   description "Bitcoin Perpetual futures, quoted, settled & margined in US Dollar",
 *   quoting_asset id 14 symbol USD, settling_asset id 14 symbol USD.
 *   contract_unit_currency is BTC. That is the quantity unit, not settlement.
 *   ETHUSD id 3136 has the same USD/USD asset objects.
 *   All 252 live perpetuals on GET /v2/products that day were USD/USD vanilla.
 *   The swagger file has no USDINR or live FX endpoint.
 * - https://docs.delta.exchange/ contradicts itself on the same page.
 *   The settling-asset glossary says BTCUSD is margined and settled in USD.
 *   The product table says product 27 and 3136 are margined and settled in INR.
 *   An example product JSON says "quoted, settled & margined in USD".
 *   The India user guide says contracts are notionally USD, balances stay INR,
 *   and realisation is effectively INR at a fixed 85. None of those pages name
 *   realized_pnl or unrealized_pnl. A symbol such as BTCUSD is not a currency.
 *   Position PnL stays unused.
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