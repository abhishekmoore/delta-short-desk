/**
 * Wallet-transaction classification for the configured loss guard.
 *
 * Official sources, read 2026-12-09:
 * - Swagger host api.india.delta.exchange, definition TransactionTypes.
 *   Transaction.amount: "amount credited/debited in this transaction (+ for credited, - for debited)".
 *   Transaction also has asset_id and asset_symbol. Wallet.asset_symbol is a
 *   currency name. Transaction.asset_symbol is typed as integer in the same
 *   swagger file, which contradicts the wallet field, so a non-string symbol
 *   is not treated as INR. Authenticated samples were not read.
 * - Wallet.balance: "Total wallet balance". It does not say the figure includes unrealized PnL.
 *   The docs margins-channel comment "deposits - withdrawals + realised_cashflows"
 *   is not the India REST field definition. The India cross-margin guide lists
 *   wallet balances and unrealised PnL as separate collateral terms. Neither
 *   source was confirmed against an authenticated Wallet.balance sample.
 * - Position.unrealized_pnl / realized_pnl descriptions do not state a unit, so they are not summed.
 * - The India tax CSV guide says balances remain INR and displayed amounts are
 *   USD at a fixed 85, and that futures cashflow on that spreadsheet equals
 *   realised P/L. That article does not define REST Transaction.amount.
 *   cashflow stays ambiguous. 85 is not applied here.
 * - India isolated-margin guide: unrealized PnL is not part of position margin or order margin.
 *   Those margins are allocated from wallet balance. Available balance is what is left.
 *   https://guides.delta.exchange/delta-exchange-india-user-guide/trading-guide/margin-explainer/margin-explainer
 * - India cross-margin guide lists wallet balance and unrealised PnL as separate collateral terms.
 *   https://guides.delta.exchange/delta-exchange-india-user-guide/trading-guide/margin-explainer/cross-margin
 *
 * Realised trading loss is the sum of described trading-ledger amounts
 * (commission, funding, settlement, liquidation fee, rebates, fill appropriation).
 * cashflow is only "generic cash credit or debit". revert does not name the
 * prior transaction. Either one makes the guard unavailable. External rows
 * (deposits, withdrawals, transfers, bonuses) are not trading loss. They still
 * have to appear in the ledger so the wallet balance can be reconciled.
 * A row is counted only when its asset_symbol string equals the selected
 * wallet asset. A missing symbol, a non-string symbol, or a different asset
 * makes the guard unavailable. USD amounts are not multiplied by 85.
 */

export const LOSS_GUARD_UNAVAILABLE = "The loss guard is unavailable. No new entry.";

/** Enum copied from swagger TransactionTypes. Interest_credit appears twice in that file. */
export const PUBLISHED_TRANSACTION_TYPES = [
  "cashflow",
  "deposit",
  "withdrawal",
  "commission",
  "conversion",
  "funding",
  "settlement",
  "liquidation_fee",
  "spot_trade",
  "withdrawal_cancellation",
  "referral_bonus",
  "sub_account_transfer",
  "commission_rebate",
  "promo_credit",
  "trading_credits",
  "trading_credits_forfeited",
  "trading_credits_paid",
  "trading_fee_credits_paid_liquidation_fee",
  "trading_credits_reverted",
  "interest_credit",
  "external_deposit",
  "credit_line",
  "trading_competition",
  "fund_deposit",
  "fund_withdrawal",
  "fund_wallet_deposit",
  "fund_wallet_withdrawal",
  "fund_reward",
  "trade_farming_reward",
  "revert",
  "raf_bonus",
  "fill_appropriation",
  "incident_compensation",
] as const;

/**
 * Types that the India swagger describes as trading PnL, fees, or funding.
 * cashflow is not in this list. Its description is only "Generic cash credit
 * or debit on the wallet", so it is ambiguous and fails the guard closed.
 * revert is "Reversal of a prior wallet transaction" and does not say which
 * prior type, so it is ambiguous too.
 */
export const TRADING_TRANSACTION_TYPES = [
  "commission",
  "funding",
  "settlement",
  "liquidation_fee",
  "commission_rebate",
  "trading_credits_paid",
  "trading_fee_credits_paid_liquidation_fee",
  "fill_appropriation",
] as const;

/**
 * Published types whose description does not say whether the amount is
 * realized trading loss. They are never treated as zero and never treated
 * as external cash.
 */
export const AMBIGUOUS_TRANSACTION_TYPES = ["cashflow", "revert"] as const;

const PUBLISHED = new Set<string>(PUBLISHED_TRANSACTION_TYPES);
const TRADING = new Set<string>(TRADING_TRANSACTION_TYPES);
const AMBIGUOUS = new Set<string>(AMBIGUOUS_TRANSACTION_TYPES);

export type LedgerRow = {
  transactionType: string;
  /** Native units of assetSymbol. Not scaled, and not used unless the asset matches. */
  amountInr: number;
  assetSymbol: string | null;
  assetId: number | null;
};

export type LedgerAsset = { asset: "INR" | "USD"; assetId: number | null };

export type LedgerTotals = {
  complete: true;
  tradingInr: number;
  externalInr: number;
  signedSumInr: number;
};

export function ledgerClass(type: string): "trading" | "external" | "ambiguous" | "unknown" {
  if (!PUBLISHED.has(type)) return "unknown";
  if (AMBIGUOUS.has(type)) return "ambiguous";
  return TRADING.has(type) ? "trading" : "external";
}

export function classifyLedger(
  rows: LedgerRow[],
  asset: LedgerAsset,
): LedgerTotals | { complete: false; reason: string } {
  if (asset.asset !== "INR") {
    return {
      complete: false,
      reason: `The selected wallet is ${asset.asset}. Transaction amounts were not converted into INR. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  let tradingInr = 0;
  let externalInr = 0;
  for (const row of rows) {
    if (!Number.isFinite(row.amountInr)) {
      return {
        complete: false,
        reason: `A wallet transaction amount was not a number. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
    const kind = ledgerClass(row.transactionType);
    if (kind === "unknown") {
      return {
        complete: false,
        reason: `Unknown wallet transaction type (${row.transactionType || "missing"}). It was not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
    if (kind === "ambiguous") {
      return {
        complete: false,
        reason: `Wallet transaction type ${row.transactionType} does not identify realized trading loss. It was not counted and not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
    const identified = rowIdentifiesAsset(row, asset);
    if (!identified.ok) return { complete: false, reason: identified.reason };
    if (kind === "trading") tradingInr += row.amountInr;
    else externalInr += row.amountInr;
  }
  return { complete: true, tradingInr, externalInr, signedSumInr: tradingInr + externalInr };
}

function rowIdentifiesAsset(
  row: LedgerRow,
  asset: LedgerAsset,
): { ok: true } | { ok: false; reason: string } {
  const symbol = row.assetSymbol;
  if (symbol != null && symbol !== asset.asset) {
    return {
      ok: false,
      reason: `Wallet transaction asset ${symbol} is not the selected ${asset.asset} wallet. It was not counted and not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  if (symbol == null) {
    if (asset.assetId == null || row.assetId == null || row.assetId !== asset.assetId) {
      return {
        ok: false,
        reason: `A wallet transaction did not name the selected ${asset.asset} wallet. It was not counted and not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
  } else if (asset.assetId != null && row.assetId != null && row.assetId !== asset.assetId) {
    return {
      ok: false,
      reason: `Wallet transaction asset id ${row.assetId} does not match the selected ${asset.asset} wallet. It was not counted and not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  return { ok: true };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** One GET /v2/wallet/transactions page. after is the next cursor, or null when the page is the last. */
export function parseTransactionPage(body: unknown): { ok: true; rows: LedgerRow[]; after: string | null } | { ok: false; reason: string } {
  const outer = asRecord(body);
  if (!outer) return { ok: false, reason: `Wallet transaction history was not an object. ${LOSS_GUARD_UNAVAILABLE}` };
  if (outer.success === false) {
    return { ok: false, reason: `Wallet transaction history was rejected. ${LOSS_GUARD_UNAVAILABLE}` };
  }
  const nested = asRecord(outer.result);
  const envelope = nested && !Array.isArray(outer.result) ? nested : outer;
  const rawRows = envelope.result;
  const meta = asRecord(envelope.meta);
  if (!Array.isArray(rawRows) || !meta) {
    return { ok: false, reason: `Wallet transaction history is unreadable. ${LOSS_GUARD_UNAVAILABLE}` };
  }
  const rows: LedgerRow[] = [];
  for (const row of rawRows) {
    const record = asRecord(row);
    if (!record || typeof record.transaction_type !== "string") {
      return { ok: false, reason: `Wallet transaction history contains an unreadable row. ${LOSS_GUARD_UNAVAILABLE}` };
    }
    const amount = Number(record.amount);
    if (!Number.isFinite(amount)) {
      return { ok: false, reason: `A wallet transaction amount was not a number. ${LOSS_GUARD_UNAVAILABLE}` };
    }
    const named = record.asset_symbol;
    let assetSymbol: string | null = null;
    if (typeof named === "string" && named.trim() !== "") assetSymbol = named.trim().toUpperCase();
    else if (named != null && named !== "") {
      return {
        ok: false,
        reason: `A wallet transaction asset_symbol did not name a currency. It was not counted and not ignored. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
    let assetId: number | null = null;
    if (record.asset_id != null && record.asset_id !== "") {
      const id = Number(record.asset_id);
      if (!Number.isInteger(id)) {
        return { ok: false, reason: `A wallet transaction asset_id was not an integer. ${LOSS_GUARD_UNAVAILABLE}` };
      }
      assetId = id;
    }
    rows.push({ transactionType: record.transaction_type, amountInr: amount, assetSymbol, assetId });
  }
  const after = meta.after == null || meta.after === "" ? null : String(meta.after);
  return { ok: true, rows, after };
}
