import { gateOutagePost } from "./authority.ts";
import { ORDER_LIST_QUERY, runLiveSession, type LiveExchange, type LiveIntent } from "./session.ts";
import { readMarginedBook, readOrderBook, parseStrictOrder, stopCoversPosition } from "./reconcile.ts";
import { bindConfirmedShort, markConfirmedFlat, stopIntentBinds, type ManagementToken, type StopProvenance } from "./token.ts";
import { decideManagement, classifyClientLookup, type OrderView, type PositionView } from "./outage-policy.ts";
import { managementIntegrityOk, managementLockHeld, readManagementToken, stateDirFromEnv, writeManagementToken } from "./token-store.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { HARD_OUTAGE_LEVERAGE_CEILING, readRiskPolicy } from "./risk-policy.ts";
import { stableStopClientId } from "./orders.ts";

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
  const expectedStop = token?.stopIntent && short &&
    stopIntentBinds(token, token.stopIntent, short, input.now)
      ? {
          clientOrderId: token.stopIntent.source === "book-confirmed"
            ? token.stopIntent.coveringClientOrderId!
            : stableStopClientId(token.trialId, short.productId, token.shortGeneration),
          stopPrice: token.stopIntent.stopPriceUsd,
        }
      : null;
  const covering =
    orders === "readable" && parsedOrders && parsedOrders.ok && short
      ? coveringStop(orderBody, short, expectedStop) != null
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
      lookup = classifyClientLookup(body, {
        clientOrderId: token.inflight.clientOrderId,
        productId: token.inflight.productId,
        role: token.inflight.role,
      });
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
    if (
      pending?.role === "entry" &&
      pending.trialId === token.trialId &&
      short &&
      short.productId === pending.productId &&
      short.symbol === pending.productSymbol
    ) {
      const provenance: StopProvenance | null =
        pending.stopPriceUsd != null && pending.stopPriceUsd > 0
          ? { source: "entry-intent", stopPriceUsd: pending.stopPriceUsd, entryClientOrderId: pending.clientOrderId }
          : null;
      cleared = bindConfirmedShort(cleared, short, input.now, provenance);
    }
    next = cleared;
  }
  if (next && position.kind === "flat" && !next.inflight) {
    next = markConfirmedFlat(next, input.now);
  }
  if (next && decision.bindShort && short && !next.inflight) {
    next = bindConfirmedShort(next, short, input.now, null);
  }
  const bookStop = short && orders === "readable"
    ? coveringStop(orderBody, short, expectedStop)
    : null;
  if (next && short && bookStop && !next.inflight && next.flatAt == null) {
    const bound = next.stopIntent != null && stopIntentBinds(next, next.stopIntent, short, input.now);
    if (!bound) {
      next = bindConfirmedShort(next, short, input.now, {
        source: "book-confirmed",
        stopPriceUsd: bookStop.stopPriceUsd,
        coveringClientOrderId: bookStop.clientOrderId,
      });
    }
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

function coveringStop(
  body: unknown,
  short: { productId: number; size: number },
  expected: { clientOrderId: string; stopPrice: number } | null,
): { stopPriceUsd: number; clientOrderId: string } | null {
  const book = readOrderBook(body);
  if (!book.ok || book.truncated) return null;
  const rows = Array.isArray(body)
    ? body
    : body && typeof body === "object" && Array.isArray((body as { result?: unknown }).result)
      ? ((body as { result: unknown[] }).result)
      : null;
  if (!rows) return null;
  const found: { stopPriceUsd: number; clientOrderId: string }[] = [];
  for (const row of rows) {
    const order = parseStrictOrder(row);
    if (!order) continue;
    const price = order.stopPrice;
    const strictCandidate =
      (order.state === "pending" || order.state === "open") &&
      order.productId === short.productId &&
      order.stopOrderType === "stop_loss_order" &&
      order.stopTriggerMethod === "mark_price" &&
      order.reduceOnly &&
      order.side === "buy" &&
      order.size + 1e-9 >= Math.abs(short.size) &&
      order.clientOrderId != null &&
      price != null &&
      (expected == null ||
        (order.clientOrderId === expected.clientOrderId &&
          Math.abs(price - expected.stopPrice) <= Math.max(1e-8, expected.stopPrice * 1e-8)));
    if (!strictCandidate) continue;
    if (!row || typeof row !== "object" || Array.isArray(row)) return null;
    if (!order.clientOrderId || !(price! > 0) || !Number.isFinite(price)) return null;
    found.push({ stopPriceUsd: price!, clientOrderId: order.clientOrderId });
  }
  return found.length === 1 ? found[0] : null;
}

function managementIntent(token: ManagementToken, now: number, kill: boolean, databaseAvailable: boolean): LiveIntent {
  const fresh =
    token.productId != null && token.productSymbol != null && token.confirmedShortSize != null
      ? { productId: token.productId, symbol: token.productSymbol, size: token.confirmedShortSize }
      : null;
  const stop =
    token.stopIntent && fresh && stopIntentBinds(token, token.stopIntent, fresh, now) ? token.stopIntent.stopPriceUsd : null;
  const policy = readRiskPolicy(process.env);
  return {
    apiBase: INDIA_API_ORIGIN,
    now,
    cycleBucket: Math.floor(now / 60_000),
    trialId: token.trialId,
    armedAt: token.armedAt,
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
    configuredLeverageCap: policy.ok ? policy.policy.outageLeverageCap : HARD_OUTAGE_LEVERAGE_CEILING,
    feeRate: 0,
    fundingRate: 0,
    slippageBps: 5,
    minQty: 1,
    maxQty: null,
    riskApproved: false,
    riskApprovedQty: 0,
    riskPolicy: policy.ok ? policy.policy : null,
    consecutiveLosingCloses: null,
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
