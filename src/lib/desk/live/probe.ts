import { createDeltaExchange } from "./http.ts";
import { ACCOUNT_MARGIN_PATH, ACCOUNT_PREFERENCES_PATH, marginModeFromSubaccounts } from "./margin.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { accountReadyForNewEntry, readMarginedBook, readOrderBook } from "./reconcile.ts";
import { readRiskPolicy } from "./risk-policy.ts";
import { ORDER_LIST_QUERY, type LiveCall, type LiveExchange } from "./session.ts";
import { selectInrFuturesWallet } from "./wallet.ts";

export type ProbeProduct = {
  productId: number | null;
  symbol: string | null;
  contractType: string | null;
  notionalType: string | null;
  contractValue: string | null;
  settlingAsset: string | null;
  quotingAsset: string | null;
  state: string | null;
};

export type MarginAccountDiagnostic = {
  id: number | null;
  isSubAccount: boolean | null;
  marginMode: string | null;
  matchesWalletUserId: boolean;
};

export type ProbeReport = {
  readOnly: true;
  suitable: boolean;
  reason: string;
  marginMode: string | null;
  marginModeSource: string | null;
  identityVerified: boolean;
  positionCount: number;
  orderCount: number;
  walletAvailableInr: number | null;
  walletTotalInr: number | null;
  walletUnitNote: string | null;
  walletUserId: number | null;
  marginAccounts: MarginAccountDiagnostic[];
  leverage: string | null;
  product: ProbeProduct | null;
  host: string;
  methodsUsed: string[];
};

function readEnvelopeList(body: unknown, label: string): { ok: true; rows: unknown[] } | { ok: false; reason: string } {
  if (Array.isArray(body)) return { ok: true, rows: body };
  if (!body || typeof body !== "object") return { ok: false, reason: `${label} response was not a list.` };
  const record = body as Record<string, unknown>;
  if (record.success === false) return { ok: false, reason: `${label} read was rejected.` };
  if (!("result" in record)) return { ok: false, reason: `${label} response has no result.` };
  if (!Array.isArray(record.result)) return { ok: false, reason: `${label} result was not a list.` };
  return { ok: true, rows: record.result };
}

function assetSymbol(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof (value as { symbol?: unknown }).symbol === "string") {
    return (value as { symbol: string }).symbol;
  }
  return null;
}

function readProduct(row: unknown): ProbeProduct | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const item = row as Record<string, unknown>;
  const symbol = typeof item.symbol === "string" ? item.symbol : null;
  if (!symbol && item.contract_value == null && item.contract_type == null) return null;
  const idValue = Number(item.id);
  return {
    productId: Number.isSafeInteger(idValue) && idValue > 0 ? idValue : null,
    symbol,
    contractType: typeof item.contract_type === "string" ? item.contract_type : null,
    notionalType: typeof item.notional_type === "string" ? item.notional_type : null,
    contractValue: item.contract_value == null ? null : String(item.contract_value),
    settlingAsset: assetSymbol(item.settling_asset),
    quotingAsset: assetSymbol(item.quoting_asset),
    state: typeof item.state === "string" ? item.state : null,
  };
}

function emptyProbe(reason: string): ProbeReport {
  return {
    readOnly: true,
    suitable: false,
    reason,
    marginMode: null,
    marginModeSource: null,
    identityVerified: false,
    positionCount: 0,
    orderCount: 0,
    walletAvailableInr: null,
    walletTotalInr: null,
    walletUnitNote: null,
    walletUserId: null,
    marginAccounts: [],
    leverage: null,
    product: null,
    host: INDIA_API_ORIGIN,
    methodsUsed: [],
  };
}

/**
 * Authenticated reads only. Throws if a non-GET is attempted.
 * Position and order bodies use the strict parsers. An empty list is empty.
 * A malformed row, missing result, rejected response, or truncated page is not
 * flat and is not suitable. Does not place, cancel, or change margin or leverage.
 */
export async function probeAccount(exchange: LiveExchange, productId: number | null): Promise<ProbeReport> {
  const methodsUsed: string[] = [];
  const raw = async (input: LiveCall) => {
    if (input.method !== "GET") throw new Error(`Read-only probe refuses ${input.method} ${input.path}.`);
    methodsUsed.push(`GET ${input.path}`);
    return exchange.call(input);
  };
  const call = async (input: LiveCall) => {
    const body = await raw(input);
    if (!body || typeof body !== "object") return body;
    const record = body as { result?: unknown };
    return "result" in record ? record.result : body;
  };
  const walletList = readEnvelopeList(await raw({ method: "GET", path: "/v2/wallet/balances" }), "Wallet");
  let walletError: string | null = null;
  const policy = readRiskPolicy(process.env);
  const wallet = walletList.ok ? selectInrFuturesWallet(walletList.rows, policy.ok ? policy.policy.inrPerUsd : null) : null;
  if (!walletList.ok) walletError = walletList.reason;
  else if (wallet && "error" in wallet) walletError = wallet.error;
  const walletRow = wallet && !("error" in wallet) ? wallet : null;
  let marginMode: string | null = null;
  let marginModeSource: string | null = null;
  let identityVerified = false;
  let marginError: string | null = null;
  let marginAccounts: MarginAccountDiagnostic[] = [];
  if (walletRow) {
    const marginList = readEnvelopeList(await raw({ method: "GET", path: ACCOUNT_MARGIN_PATH }), "Margin");
    if (!marginList.ok) marginError = marginList.reason;
    else {
      marginAccounts = marginList.rows.map((row): MarginAccountDiagnostic => {
        const item = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
        const idValue = Number(item.id);
        return {
          id: Number.isFinite(idValue) ? idValue : null,
          isSubAccount: typeof item.is_sub_account === "boolean" ? item.is_sub_account : null,
          marginMode: typeof item.margin_mode === "string" ? item.margin_mode : null,
          matchesWalletUserId: Number.isFinite(idValue) && idValue === walletRow.userId,
        };
      });
      const preferences = await raw({ method: "GET", path: ACCOUNT_PREFERENCES_PATH });
      const resolvedMode = marginModeFromSubaccounts(
        marginList.rows,
        walletRow.userId,
        preferences,
        process.env.DELTA_MARGIN_MODE_MANUAL_CONFIRMATION,
      );
      identityVerified = !("error" in resolvedMode);
      if ("marginMode" in resolvedMode) {
        marginMode = resolvedMode.marginMode;
        marginModeSource = resolvedMode.source;
      } else marginError = resolvedMode.error;
    }
  } else {
    marginError = walletError;
  }
  const positionBook = readMarginedBook(await raw({ method: "GET", path: "/v2/positions/margined" }));
  const orderBook = readOrderBook(await raw({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }));
  const positionRows = positionBook.ok ? positionBook.positions : [];
  const orderRows = orderBook.ok && !orderBook.truncated ? orderBook.orders : [];
  const bookError = !positionBook.ok
    ? positionBook.reason
    : !orderBook.ok
      ? orderBook.reason
      : orderBook.truncated
        ? "The order list was truncated. The order book was not treated as empty."
        : null;
  const productBody = await call({
    method: "GET",
    path: "/v2/products",
    query: "contract_types=perpetual_futures&states=live&page_size=1",
  });
  const listed = Array.isArray(productBody) ? readProduct(productBody[0]) : null;
  const focus = positionRows[0] ?? null;
  const focused = focus
    ? readProduct(await call({ method: "GET", path: `/v2/products/${encodeURIComponent(focus.symbol)}` }))
    : null;
  const product = focused ?? listed;
  const leverageProductId = productId ?? focus?.productId ?? product?.productId ?? null;
  let leverage: string | null = null;
  if (leverageProductId != null) {
    const lev = await call({ method: "GET", path: `/v2/products/${leverageProductId}/orders/leverage` });
    if (lev && typeof lev === "object" && "leverage" in lev) leverage = String((lev as { leverage: unknown }).leverage);
  }
  const ready = accountReadyForNewEntry({ marginMode, positions: positionRows, orders: orderRows });
  return {
    readOnly: true,
    suitable: bookError == null && walletError == null && ready.ok,
    reason: bookError ?? walletError ?? marginError ?? (ready.ok ? "Flat isolated account. No order was sent." : ready.error),
    marginMode,
    marginModeSource,
    identityVerified,
    positionCount: positionRows.length,
    orderCount: orderRows.length,
    walletAvailableInr: walletRow ? walletRow.available : null,
    walletTotalInr: walletRow ? walletRow.total : null,
    walletUnitNote: walletRow ? walletRow.unitNote : null,
    walletUserId: walletRow ? walletRow.userId : null,
    marginAccounts,
    leverage,
    product,
    host: INDIA_API_ORIGIN,
    methodsUsed,
  };
}

export async function readOnlyAccount(productId: number | null = null): Promise<ProbeReport> {
  const apiKey = process.env.DELTA_API_KEY?.trim() ?? "";
  const apiSecret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (!apiKey || !apiSecret) return emptyProbe("DELTA_API_KEY or DELTA_API_SECRET is missing. No request was sent.");
  const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey, apiSecret });
  return probeAccount(exchange, productId);
}
