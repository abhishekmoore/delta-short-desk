/**
 * Wallet-transaction classification for the ₹500 trial gate.
 *
 * Official sources, read 2026-12-09:
 * - Swagger host api.india.delta.exchange, definition TransactionTypes.
 *   Transaction.amount: "amount credited/debited in this transaction (+ for credited, - for debited)".
 *   No currency field. This desk reads the INR wallet only.
 * - Wallet.balance: "Total wallet balance". It does not say the figure includes unrealized PnL.
 * - Position.unrealized_pnl / realized_pnl descriptions do not state a unit, so they are not summed.
 * - India isolated-margin guide: unrealized PnL is not part of position margin or order margin.
 *   Those margins are allocated from wallet balance. Available balance is what is left.
 *   https://guides.delta.exchange/delta-exchange-india-user-guide/trading-guide/margin-explainer/margin-explainer
 * - India cross-margin guide lists wallet balance and unrealised PnL as separate collateral terms.
 *   https://guides.delta.exchange/delta-exchange-india-user-guide/trading-guide/margin-explainer/cross-margin
 *
 * Realised trading loss is the sum of trading-ledger amounts. Unrealised loss is the vanilla
 * mark formula in INR. Wallet balance is a reconciliation check only. It is not added again.
 * An unknown type is never dropped and never treated as zero.
 */

export const LOSS_GUARD_UNAVAILABLE = "The ₹500 loss guard is unavailable. No new entry.";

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
 * Types that move trading PnL, fees, or funding.
 * cashflow is the generic trading credit/debit in the published enum.
 * It is counted once here and is not also taken from wallet balance.
 */
export const TRADING_TRANSACTION_TYPES = [
  "cashflow",
  "commission",
  "funding",
  "settlement",
  "liquidation_fee",
  "commission_rebate",
  "trading_credits_paid",
  "trading_fee_credits_paid_liquidation_fee",
  "fill_appropriation",
] as const;

const PUBLISHED = new Set<string>(PUBLISHED_TRANSACTION_TYPES);
const TRADING = new Set<string>(TRADING_TRANSACTION_TYPES);

export type LedgerRow = { transactionType: string; amountInr: number };

export type LedgerTotals = {
  complete: true;
  tradingInr: number;
  externalInr: number;
  signedSumInr: number;
};

export function ledgerClass(type: string): "trading" | "external" | "unknown" {
  if (!PUBLISHED.has(type)) return "unknown";
  return TRADING.has(type) ? "trading" : "external";
}

export function classifyLedger(rows: LedgerRow[]): LedgerTotals | { complete: false; reason: string } {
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
    if (kind === "trading") tradingInr += row.amountInr;
    else externalInr += row.amountInr;
  }
  return { complete: true, tradingInr, externalInr, signedSumInr: tradingInr + externalInr };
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
    rows.push({ transactionType: record.transaction_type, amountInr: amount });
  }
  const after = meta.after == null || meta.after === "" ? null : String(meta.after);
  return { ok: true, rows, after };
}
