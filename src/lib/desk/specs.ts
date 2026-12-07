import { finite } from "./math.ts";
import type { Quote } from "./types.ts";

export type ContractSpec = {
  symbol: string;
  productId: number;
  contractType: string;
  notionalType: string;
  contractValue: number;
  contractUnitCurrency: string;
  tickSize: number;
  initialMargin: number | null;
  positionSizeLimit: number | null;
  minOrderSize: number | null;
  takerFeeRate: number | null;
  makerFeeRate: number | null;
  quotingAsset: string;
  settlingAsset: string;
  /** Vanilla USD perpetuals only. Inverse and unknown notionals are not tradable. */
  tradable: boolean;
  reason: string | null;
  maxExchangeLeverage: number;
};

function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : String(v);
}

function assetSymbol(v: unknown): string {
  if (v && typeof v === "object" && "symbol" in v) return str((v as { symbol: unknown }).symbol).toUpperCase();
  return "";
}

/** Exchange leverage implied by initial margin. Never above the desk cap. */
export function exchangeLeverageCap(initialMargin: number | null, deskCap: number): number {
  const cap = Math.max(1, Math.floor(deskCap));
  if (initialMargin == null || !(initialMargin > 0)) return 1;
  const fromMargin = Math.floor(1 / initialMargin);
  if (fromMargin < 1) return 1;
  return Math.min(cap, fromMargin);
}

export function specFromProduct(row: Record<string, unknown>, deskLeverageCap: number): ContractSpec | null {
  const symbol = str(row.symbol).toUpperCase();
  if (!symbol) return null;
  const contractType = str(row.contract_type);
  const notionalType = str(row.notional_type).toLowerCase();
  const contractValue = finite(row.contract_value);
  const tickSize = finite(row.tick_size);
  const initialMargin = finite(row.initial_margin);
  const quotingAsset = assetSymbol(row.quoting_asset);
  const settlingAsset = assetSymbol(row.settling_asset);
  const positionSizeLimit = finite(row.position_size_limit);
  const minOrderSize = finite(row.min_size) ?? finite(row.minimum_order_size);
  let reason: string | null = null;
  let tradable = true;
  if (contractType !== "perpetual_futures") {
    tradable = false;
    reason = `unsupported contract type ${contractType || "unknown"}`;
  } else if (notionalType !== "vanilla") {
    tradable = false;
    reason = `unsupported notional ${notionalType || "unknown"}. Inverse PnL is not implemented.`;
  } else if (contractValue == null || !(contractValue > 0)) {
    tradable = false;
    reason = "missing contract value";
  } else if (tickSize == null || !(tickSize > 0)) {
    tradable = false;
    reason = "missing tick size";
  } else if (quotingAsset && quotingAsset !== "USD" && quotingAsset !== "USDT") {
    tradable = false;
    reason = `quote asset ${quotingAsset} is not USD`;
  } else if (settlingAsset && settlingAsset !== "USD" && settlingAsset !== "USDT") {
    tradable = false;
    reason = `settlement asset ${settlingAsset} is not USD`;
  }
  return {
    symbol,
    productId: finite(row.id) ?? finite(row.product_id) ?? 0,
    contractType,
    notionalType: notionalType || "unknown",
    contractValue: contractValue ?? 0,
    contractUnitCurrency: str(row.contract_unit_currency).toUpperCase(),
    tickSize: tickSize ?? 0,
    initialMargin,
    positionSizeLimit: positionSizeLimit != null && positionSizeLimit > 0 ? positionSizeLimit : null,
    minOrderSize: minOrderSize != null && minOrderSize > 0 ? minOrderSize : 1,
    takerFeeRate: finite(row.taker_commission_rate),
    makerFeeRate: finite(row.maker_commission_rate),
    quotingAsset,
    settlingAsset,
    tradable,
    reason,
    maxExchangeLeverage: exchangeLeverageCap(initialMargin, deskLeverageCap),
  };
}

export function indexSpecs(rows: Record<string, unknown>[], deskLeverageCap: number): Map<string, ContractSpec> {
  const map = new Map<string, ContractSpec>();
  for (const row of rows) {
    const spec = specFromProduct(row, deskLeverageCap);
    if (spec) map.set(spec.symbol, spec);
  }
  return map;
}

export function feeBpsFromSpec(spec: ContractSpec | undefined, fallback: number): number {
  if (spec?.takerFeeRate != null && spec.takerFeeRate >= 0) return spec.takerFeeRate * 10_000;
  return fallback;
}

/**
 * Short prices on the contract tick.
 * Entry floors (we do not assume a better sale). Stop ceils (stays at or above).
 * Targets floor so they stay at or below the raw level.
 */
export function alignShortPrices(
  entry: number,
  stop: number,
  tp1: number,
  tp2: number,
  tick: number,
): { entry: number; stop: number; tp1: number; tp2: number } {
  return {
    entry: alignTick(entry, tick, "floor"),
    stop: alignTick(stop, tick, "ceil"),
    tp1: alignTick(tp1, tick, "floor"),
    tp2: alignTick(tp2, tick, "floor"),
  };
}

export function alignTick(price: number, tick: number, mode: "floor" | "ceil" | "round"): number {
  if (!(tick > 0) || !Number.isFinite(price)) return price;
  const n = price / tick;
  const nudged = mode === "floor" ? n + 1e-9 : mode === "ceil" ? n - 1e-9 : n;
  const k = mode === "floor" ? Math.floor(nudged) : mode === "ceil" ? Math.ceil(nudged) : Math.round(nudged);
  const out = k * tick;
  const decimals = tick >= 1 ? 0 : Math.min(10, Math.ceil(-Math.log10(tick)) + 2);
  return Number(out.toFixed(decimals));
}

export function applySpec(quote: Quote, spec: ContractSpec | undefined, fallbackFeeBps: number): Quote {
  if (!spec) {
    return {
      ...quote,
      notionalType: "unknown",
      maxExchangeLeverage: 1,
      positionSizeLimit: null,
      minOrderSize: 1,
      tradable: false,
      tradableReason: "product spec not loaded",
      feeBps: fallbackFeeBps,
    };
  }
  return {
    ...quote,
    productId: spec.productId || quote.productId,
    contractValue: spec.tradable ? spec.contractValue : quote.contractValue,
    tickSize: spec.tickSize || quote.tickSize,
    notionalType: spec.notionalType,
    maxExchangeLeverage: spec.maxExchangeLeverage,
    positionSizeLimit: spec.positionSizeLimit,
    minOrderSize: spec.minOrderSize ?? 1,
    tradable: spec.tradable,
    tradableReason: spec.reason,
    feeBps: feeBpsFromSpec(spec, fallbackFeeBps),
  };
}
