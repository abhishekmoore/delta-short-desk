import { DELTA_INDIA_INR_PER_USD } from "./fx.ts";

export type FuturesWallet = {
  /** INR row, or a USD row converted at the fixed platform rate. */
  asset: "INR" | "USD";
  /** Available balance in INR. This is the sizing input. */
  available: number;
  /** Total wallet balance in INR. Isolated margin lock is inside this, not a loss by itself. */
  total: number;
  nativeAvailable: number;
  userId: number;
  /** Present only when the balance row included a numeric asset_id. */
  assetId: number | null;
  unitNote: string;
};

type Row = Record<string, unknown>;

function rowsOf(value: unknown): Row[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter((row): row is Row => !!row && typeof row === "object");
}

function sameAsset(rows: Row[], symbol: string): Row[] {
  return rows.filter((row) => String(row.asset_symbol ?? "").toUpperCase() === symbol);
}

/**
 * `GET /v2/wallet/balances` amounts are in the row's asset.
 * An INR row is already rupees. A USD-only row is the platform's USD display
 * of the same INR balance, so it is multiplied by 85. The two are not added.
 * USDT and spot rows are ignored. Position PnL is not read from this payload.
 */
export function selectInrFuturesWallet(rows: unknown): FuturesWallet | { error: string } {
  const list = rowsOf(rows);
  if (!list) return { error: "Wallet payload was not a list." };
  const inr = sameAsset(list, "INR");
  const usd = sameAsset(list, "USD");
  if (inr.length > 1) return { error: "More than one INR wallet row. Refusing to guess." };
  if (usd.length > 1) return { error: "More than one USD wallet row. Refusing to guess." };

  // Delta India may expose an INR-denominated display row with zero available
  // while the actual futures collateral is represented by its USD row. Prefer
  // a usable INR row, but fall back to the single USD row when INR is unusable.
  if (inr.length === 1) {
    const inrWallet = fromRow(inr[0], "INR");
    if (!("error" in inrWallet)) return inrWallet;
    if (usd.length !== 1) return inrWallet;
  }
  if (usd.length === 1) return fromRow(usd[0], "USD");
  if (inr.length === 1) return fromRow(inr[0], "INR");
  return { error: "No INR wallet row and no USD display row. USDT and spot balances are not used." };
}

function fromRow(row: Row, asset: "INR" | "USD"): FuturesWallet | { error: string } {
  const native = Number(row.available_balance);
  const totalMissing = row.balance == null || (typeof row.balance === "string" && row.balance.trim() === "");
  const nativeTotal = totalMissing ? Number.NaN : Number(row.balance);
  const userId = Number(row.user_id);
  if (!Number.isFinite(native) || !(native > 0)) {
    return { error: `${asset} available_balance is missing or zero.` };
  }
  if (!Number.isFinite(nativeTotal) || nativeTotal < 0) {
    return { error: `${asset} balance is missing or invalid. Trial loss cannot be measured.` };
  }
  if (!Number.isFinite(userId)) return { error: `${asset} wallet has no user id.` };
  const assetIdRaw = row.asset_id == null || row.asset_id === "" ? Number.NaN : Number(row.asset_id);
  const assetId = Number.isInteger(assetIdRaw) ? assetIdRaw : null;
  const scale = asset === "USD" ? DELTA_INDIA_INR_PER_USD : 1;
  const totalNative = nativeTotal;
  return {
    asset,
    available: native * scale,
    total: totalNative * scale,
    nativeAvailable: native,
    userId,
    assetId,
    unitNote:
      asset === "INR"
        ? "INR available_balance is used as rupees. A USD row, if present, is not added."
        : "No INR row. USD available_balance was multiplied by the fixed platform rate of 85.",
  };
}
