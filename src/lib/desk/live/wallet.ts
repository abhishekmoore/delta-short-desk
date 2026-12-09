export type FuturesWallet = {
  /** INR row, or a USD row converted only at an explicit operator rate. */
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
 * An INR row is already rupees. A USD-only row is not multiplied by 85.
 * It is converted only when the caller passes a finite INR-per-USD rate.
 * That rate is the operator's configured number, not a live FX print.
 * The two rows are not added. USDT and spot rows are ignored.
 * Position PnL is not read from this payload.
 */
export function selectInrFuturesWallet(rows: unknown, inrPerUsd: number | null = null): FuturesWallet | { error: string } {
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
    const inrWallet = fromRow(inr[0], "INR", null);
    if (!("error" in inrWallet)) return inrWallet;
    if (usd.length !== 1) return inrWallet;
  }
  if (usd.length === 1) return fromRow(usd[0], "USD", inrPerUsd);
  if (inr.length === 1) return fromRow(inr[0], "INR", null);
  return { error: "No INR wallet row and no USD display row. USDT and spot balances are not used." };
}

function fromRow(row: Row, asset: "INR" | "USD", inrPerUsd: number | null): FuturesWallet | { error: string } {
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
  if (asset === "USD") {
    if (inrPerUsd == null || !Number.isFinite(inrPerUsd) || !(inrPerUsd > 0) || inrPerUsd > 1_000) {
      return { error: "USD wallet was not converted. No valid INR-per-USD rate was supplied. Nothing was treated as rupees." };
    }
  }
  const scale = asset === "USD" ? (inrPerUsd as number) : 1;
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
        : `No INR row. USD available_balance was multiplied by the operator-configured rate ${inrPerUsd}. This is not a live FX print.`,
  };
}
