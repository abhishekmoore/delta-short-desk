import { gateOutagePost } from "./authority.ts";
import { ORDER_LIST_QUERY, runLiveSession, type LiveExchange, type LiveIntent } from "./session.ts";
import { readMarginedBook, readOrderBook, stopCoversPosition } from "./reconcile.ts";
import { bindConfirmedShort, type ManagementToken } from "./token.ts";
import { decideManagement, classifyClientLookup, type OrderView, type PositionView } from "./outage-policy.ts";
import { managementIntegrityOk, managementLockHeld, readManagementToken, stateDirFromEnv, writeManagementToken } from "./token-store.ts";
import { INDIA_API_ORIGIN } from "./product.ts";

export type OutageCycleResult = {
  phrase: string | null;
  manual: boolean;
  posted: boolean;
  observeOnly: boolean;
};

function positionView(body: unknown): PositionView {
  const book = readMarginedBook(body);
  if (!book.ok) return { kind: "unknown" };
  const open = book.positions.filter((position) => position.size !== 0);
  if (open.length === 0) return { kind: "flat" };
  if (open.length > 1) return { kind: "multi" };
  const position = open[0];
  if (!position) return { kind: "unknown" };
  if (position.size > 0) return { kind: "long", productId: position.productId, symbol: position.symbol };
  return {
    kind: "short",
    productId: position.productId,
    symbol: position.symbol,
    size: position.size,
    isolated: position.marginMode === "isolated",
  };
}

export async function runOutageManagement(input: {
  now: number;
  exchange: LiveExchange | null;
  readOnly: boolean;
  databaseAvailable: boolean;
}): Promise<OutageCycleResult> {
  const dir = stateDirFromEnv();
  const integrityOk = dir != null && managementLockHeld() && (await managementIntegrityOk());
  if (!dir || !integrityOk || !input.exchange) {
    if (input.readOnly) {
      return {
        phrase: "READ ONLY AFTER OWNERSHIP CHANGE. No order was sent.",
        manual: true,
        posted: false,
        observeOnly: true,
      };
    }
    return {
      phrase: input.databaseAvailable
        ? "LOCK INTEGRITY FAILED. Management authority revoked. No order was sent."
        : "DATABASE UNAVAILABLE. New entries are disabled. No management order was sent.",
      manual: true,
      posted: false,
      observeOnly: true,
    };
  }
  if (input.readOnly) {
    return {
      phrase: "READ ONLY AFTER OWNERSHIP CHANGE. No order was sent.",
      manual: true,
      posted: false,
      observeOnly: true,
    };
  }
  const token = await readManagementToken(dir);
  let positionBody: unknown = null;
  let orderBody: unknown = null;
  try {
    positionBody = await input.exchange.call({ method: "GET", path: "/v2/positions/margined" });
  } catch {
    positionBody = null;
  }
  try {
    orderBody = await input.exchange.call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY });
  } catch {
    orderBody = null;
  }
  const position = positionBody == null ? ({ kind: "unknown" } as const) : positionView(positionBody);
  const parsedOrders = orderBody == null ? null : readOrderBook(orderBody);
  const orders: OrderView = parsedOrders && parsedOrders.ok && !parsedOrders.truncated ? "readable" : "unknown";
  const short = position.kind === "short" ? position : null;
  const covering =
    orders === "readable" && parsedOrders && parsedOrders.ok && short
      ? parsedOrders.orders.some((order) => stopCoversPosition(order, short))
      : orders === "readable"
        ? false
        : null;
  let lookup: "found-terminal" | "found-open" | "not-found" | "unavailable" | null = null;
  if (token?.inflight) {
    try {
      const body = await input.exchange.call({
        method: "GET",
        path: `/v2/orders/client_order_id/${encodeURIComponent(token.inflight.clientOrderId)}`,
      });
      lookup = classifyClientLookup(body, token.inflight.clientOrderId);
    } catch {
      lookup = "unavailable";
    }
  }
  const decision = decideManagement({
    token,
    lockOk: true,
    integrityOk: true,
    readOnlyCycle: false,
    position,
    orders,
    covering,
    lookup,
    now: input.now,
  });
  let next = token;
  if (token && decision.clearInflight) {
    const pending = token.inflight;
    let cleared: ManagementToken = { ...token, inflight: null };
    if (pending?.role === "entry" && short && short.productId === pending.productId) {
      const price = pending.stopPriceUsd ?? null;
      cleared = bindConfirmedShort(cleared, short, input.now, price, price != null ? "entry-intent" : null);
    }
    next = cleared;
  }
  if (next && decision.bindShort && short && !next.inflight) {
    next = bindConfirmedShort(next, short, input.now, null, null);
  }
  if (next && next !== token) {
    const wrote = await writeManagementToken(dir, next);
    if (!wrote) {
      return {
        phrase: "MANAGEMENT TOKEN WAS NOT SAVED. No order was sent.",
        manual: true,
        posted: false,
        observeOnly: true,
      };
    }
  }
  if (!next || decision.post === "none") {
    return {
      phrase: decision.phrase,
      manual: decision.manual,
      posted: false,
      observeOnly: decision.manual || decision.phrase != null,
    };
  }
  const intent = managementIntent(next, input.now, decision.post === "flatten", input.databaseAvailable);
  const before = next.inflight;
  const report = await runLiveSession(input.exchange, intent);
  const after = await readManagementToken(dir);
  return {
    phrase: decision.phrase ?? report.alert ?? report.error,
    manual: decision.manual || report.status === "unprotected" || report.status === "kill-latched",
    posted: before == null && after?.inflight != null,
    observeOnly: false,
  };
}

function managementIntent(token: ManagementToken, now: number, kill: boolean, databaseAvailable: boolean): LiveIntent {
  const stop = token.stopIntent?.stopPriceUsd ?? null;
  return {
    apiBase: INDIA_API_ORIGIN,
    now,
    cycleBucket: Math.floor(now / 60_000),
    trialId: token.trialId,
    entriesAllowed: false,
    kill,
    armedAvailableInr: token.armedAvailableInr,
    armedTotalInr: token.armedTotalInr,
    heldSymbol: token.productSymbol,
    heldStopUsd: stop,
    tickSize: null,
    symbol: token.productSymbol,
    productId: token.productId,
    settlingAsset: "",
    quotingAsset: "",
    contractType: "",
    notionalType: "",
    tradable: false,
    tradableReason: null,
    entryUsd: null,
    stopUsd: stop,
    takeProfitUsd: null,
    contractValue: null,
    initialMargin: null,
    exchangeLeverageCap: 1,
    configuredLeverageCap: 2,
    feeRate: 0,
    fundingRate: 0,
    slippageBps: 5,
    minQty: 1,
    maxQty: null,
    riskApproved: false,
    riskApprovedQty: 0,
    onMissingStop: "manual",
    shortGeneration: token.shortGeneration,
    authorizePost: (post) =>
      gateOutagePost({
        ...post,
        trialId: token.trialId,
        shortGeneration: token.shortGeneration,
        databaseAvailable,
      }),
  };
}
