import { DELTA_INDIA_INR_PER_USD } from "./fx.ts";
import { clientOrderId, entryOrder, flattenOrder, protectionOrder } from "./orders.ts";
import { liveProductAllowed } from "./product.ts";
import {
  accountReadyForNewEntry,
  parseOrder,
  parsePosition,
  reconcile,
  stopCoversPosition,
  type ExchangePosition,
  type RestingOrder,
} from "./reconcile.ts";
import { ACCOUNT_MARGIN_PATH, marginModeFromSubaccounts } from "./margin.ts";
import { DAILY_LOSS_FRACTION, liveLeverage, measureDailyLoss, sizeIsolatedShort, vanillaOpenPnlInr } from "./size.ts";
import { selectInrFuturesWallet } from "./wallet.ts";

export const ORDER_LIST_QUERY = "states=open,pending&page_size=100";
export const KILL_ATTEMPTS = 3;

export type LiveCall = {
  method: "GET" | "POST" | "PUT";
  path: string;
  query?: string;
  body?: Record<string, string | number>;
};

export type LiveExchange = {
  call(input: LiveCall): Promise<unknown>;
};

export type LiveIntent = {
  apiBase: string;
  now: number;
  cycleBucket: number;
  trialId: string;
  entriesAllowed: boolean;
  kill: boolean;
  armedAvailableInr: number;
  armedTotalInr: number | null;
  heldSymbol: string | null;
  heldStopUsd: number | null;
  tickSize: number | null;
  symbol: string | null;
  productId: number | null;
  settlingAsset: string;
  quotingAsset: string;
  contractType: string;
  notionalType: string;
  tradable: boolean;
  tradableReason: string | null;
  entryUsd: number | null;
  stopUsd: number | null;
  takeProfitUsd: number | null;
  contractValue: number | null;
  initialMargin: number | null;
  exchangeLeverageCap: number;
  configuredLeverageCap: number;
  feeRate: number;
  fundingRate: number;
  slippageBps: number;
  minQty: number;
  maxQty: number | null;
  riskApproved: boolean;
  riskApprovedQty: number;
};

export type LiveReport = {
  ordersSent: LiveCall[];
  status: string;
  error: string | null;
  alert: string | null;
  walletAvailableInr: number | null;
  marginInr: number | null;
  notionalInr: number | null;
  plannedLossInr: number | null;
  leverage: number | null;
  feesInr: number | null;
  fundingInr: number | null;
  openPnlInr: number | null;
  walletLossInr: number | null;
  inrPerUsd: number;
  marginMode: string | null;
  entryUsd: number | null;
  stopUsd: number | null;
  takeProfitUsd: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  positionSymbol: string | null;
  positionSize: number | null;
  position: ExchangePosition | null;
};

function unwrap(body: unknown): unknown {
  if (!body || typeof body !== "object") return body;
  const record = body as { success?: unknown; error?: { code?: unknown }; result?: unknown };
  if (record.success === false) {
    throw new Error(`Delta rejected the request (${String(record.error?.code ?? "error")}).`);
  }
  return "result" in record ? record.result : body;
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function decimals(tick: number): number {
  const text = tick.toString();
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

function priceString(value: number, tick: number | null): string {
  const snapped = tick && tick > 0 ? Math.round(value / tick) * tick : value;
  const places = tick && tick > 0 ? Math.min(8, decimals(tick)) : 8;
  return snapped.toFixed(places).replace(/\.?0+$/, "");
}

function filledQty(order: unknown): number {
  if (!order || typeof order !== "object") return 0;
  const row = order as { size?: unknown; unfilled_size?: unknown };
  const size = Number(row.size);
  const unfilled = Number(row.unfilled_size ?? 0);
  if (!Number.isFinite(size)) return 0;
  return Math.max(0, size - (Number.isFinite(unfilled) ? unfilled : 0));
}

function openLoss(
  positions: ExchangePosition[],
  armedAvailableInr: number,
): { value: number | null; alert: string | null } {
  const open = positions.filter((position) => position.size !== 0);
  if (open.length === 0) return { value: 0, alert: null };
  let sum = 0;
  for (const position of open) {
    const pnl = vanillaOpenPnlInr({
      size: position.size,
      contractValue: position.contractValue,
      entryUsd: position.entryPrice,
      markUsd: position.markPrice,
    });
    if (pnl == null) {
      return {
        value: null,
        alert:
          "UNMEASURED: open short is missing mark or contract value. Position realized_pnl and unrealized_pnl were not used. No new entry.",
      };
    }
    sum += pnl;
  }
  const drawdown = Math.max(0, -sum);
  const limit = armedAvailableInr * DAILY_LOSS_FRACTION;
  if (armedAvailableInr > 0 && drawdown >= limit) {
    return {
      value: sum,
      alert: `DAILY LOSS: computed open loss is ${drawdown.toFixed(2)} INR, at or past 3% of armed available. No new entry. This check does not force-close. The next cycle keeps managing the short.`,
    };
  }
  return { value: sum, alert: null };
}

function readLeverage(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const value = Number((body as { leverage?: unknown }).leverage);
  return Number.isFinite(value) ? value : null;
}

/** Real-time position read. Unknown shape is not treated as flat. */
function signedSize(body: unknown): number | null {
  if (Array.isArray(body)) {
    let size = 0;
    let saw = false;
    for (const row of body) {
      const parsed = parsePosition(row);
      if (!parsed) continue;
      size += parsed.size;
      saw = true;
    }
    return saw ? size : 0;
  }
  if (body && typeof body === "object" && "size" in body) {
    const size = Number((body as { size?: unknown }).size);
    return Number.isFinite(size) ? size : null;
  }
  return null;
}

/**
 * One armed cycle. A rejected proposal never calls POST /v2/orders.
 * A stop is protected only after GET /v2/orders shows pending or open for the filled size.
 * A kill is flattened only after GET /v2/positions?product_id= shows no short.
 */
export async function runLiveSession(exchange: LiveExchange, intent: LiveIntent): Promise<LiveReport> {
  const sent: LiveCall[] = [];
  const call = async (input: LiveCall) => {
    sent.push(input);
    return unwrap(await exchange.call(input));
  };
  let bookAlert: string | null = null;
  let bookOpenPnl: number | null = null;
  let walletLossInr: number | null = null;
  const report = (patch: Partial<LiveReport> & { status: string; error?: string | null }): LiveReport => {
    const position = patch.position ?? null;
    return {
      ordersSent: sent.filter((item) => item.method !== "GET"),
      status: patch.status,
      error: patch.error ?? null,
      alert: "alert" in patch ? (patch.alert ?? null) : bookAlert,
      walletAvailableInr: patch.walletAvailableInr ?? null,
      marginInr: patch.marginInr ?? null,
      notionalInr: patch.notionalInr ?? null,
      plannedLossInr: patch.plannedLossInr ?? null,
      leverage: patch.leverage ?? null,
      feesInr: patch.feesInr ?? null,
      fundingInr: patch.fundingInr ?? null,
      openPnlInr: patch.openPnlInr !== undefined ? patch.openPnlInr : bookOpenPnl,
      walletLossInr: patch.walletLossInr !== undefined ? patch.walletLossInr : walletLossInr,
      inrPerUsd: DELTA_INDIA_INR_PER_USD,
      marginMode: patch.marginMode ?? null,
      entryUsd: patch.entryUsd ?? intent.entryUsd,
      stopUsd: patch.stopUsd ?? intent.stopUsd,
      takeProfitUsd: patch.takeProfitUsd ?? intent.takeProfitUsd,
      realizedPnlUsd: null,
      unrealizedPnlUsd: null,
      positionSymbol: patch.positionSymbol ?? position?.symbol ?? null,
      positionSize: patch.positionSize ?? position?.size ?? null,
      position,
    };
  };

  const wallet = selectInrFuturesWallet(await call({ method: "GET", path: "/v2/wallet/balances" }));
  if ("error" in wallet) return report({ status: "blocked", error: wallet.error, marginMode: null });
  const resolvedMode = marginModeFromSubaccounts(
    await call({ method: "GET", path: ACCOUNT_MARGIN_PATH }),
    wallet.userId,
  );
  const marginMode = "marginMode" in resolvedMode ? resolvedMode.marginMode : null;
  const marginError = "error" in resolvedMode ? resolvedMode.error : null;
  const loss = measureDailyLoss({
    armedAvailableInr: intent.armedAvailableInr,
    armedTotalInr: intent.armedTotalInr,
    currentTotalInr: wallet.total,
  });
  walletLossInr = loss.measured ? loss.lossInr : null;

  const positions = asList(await call({ method: "GET", path: "/v2/positions/margined" }))
    .map(parsePosition)
    .filter((row): row is ExchangePosition => row != null);
  const marked = openLoss(positions, intent.armedAvailableInr);
  bookOpenPnl = marked.value;
  if (marked.alert) bookAlert = marked.alert;
  else if (loss.measured && loss.breached) {
    bookAlert = `DAILY LOSS: INR wallet total is down ${loss.lossInr.toFixed(2)} since arm (limit ${loss.limitInr.toFixed(2)}). No new entry.`;
  }
  const orderRows = asList(await call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }));
  if (orderRows.length >= 100) {
    const open = positions.find((position) => position.size !== 0) ?? null;
    return report({
      status: open ? "unprotected" : "blocked",
      error: "Open-order page returned 100 rows. Refusing to enter, flatten, or call a stop confirmed.",
      alert: open ? "UNPROTECTED: order list was truncated, so the short was not confirmed covered or flat." : null,
      walletAvailableInr: wallet.available,
      marginMode,
      position: open,
    });
  }
  const orders = orderRows.map(parseOrder).filter((row): row is RestingOrder => row != null);
  const entryId = intent.symbol ? clientOrderId(intent.trialId, intent.symbol, intent.cycleBucket, "entry") : null;
  const state = reconcile({ positions, orders, entryClientId: entryId });

  const confirmFlat = async (productId: number): Promise<boolean> => {
    const size = signedSize(await call({ method: "GET", path: "/v2/positions", query: `product_id=${productId}` }));
    return size === 0;
  };

  const coverLimit = (position: ExchangePosition): number | null => {
    const basis = position.entryPrice ?? intent.entryUsd;
    if (!(basis && basis > 0)) return null;
    const fromEntry = basis * (1 + Math.max(intent.slippageBps, 100) / 10_000);
    const stopPrice =
      intent.symbol === position.symbol && intent.stopUsd && intent.stopUsd > fromEntry
        ? intent.stopUsd
        : intent.heldSymbol === position.symbol && intent.heldStopUsd && intent.heldStopUsd > fromEntry
          ? intent.heldStopUsd
          : null;
    const fromStop = stopPrice ? stopPrice * (1 + Math.min(intent.slippageBps, 100) / 10_000) : fromEntry;
    return Math.max(fromEntry, fromStop);
  };

  const emergencyClose = async (position: ExchangePosition): Promise<"closed" | "open"> => {
    const limit = coverLimit(position);
    if (!limit) return "open";
    for (let attempt = 1; attempt <= KILL_ATTEMPTS; attempt += 1) {
      try {
        await call({
          method: "POST",
          path: "/v2/orders",
          body: flattenOrder({
            productId: position.productId,
            qty: Math.abs(position.size),
            limitPrice: priceString(limit, intent.tickSize),
            clientOrderId: clientOrderId(intent.trialId, position.symbol, intent.cycleBucket, "flat", attempt),
          }),
        });
      } catch {
        // A rejected cover is not a flat position. The next attempt, then the position read, decides.
      }
      if (await confirmFlat(position.productId)) return "closed";
    }
    return "open";
  };

  const closeReport = async (
    position: ExchangePosition,
    closedText: string,
    openText: string,
  ): Promise<LiveReport> => {
    const closed = await emergencyClose(position);
    if (closed === "closed") {
      return report({
        status: "flattened",
        error: closedText,
        alert: null,
        walletAvailableInr: wallet.available,
        marginMode,
        position,
        positionSize: 0,
      });
    }
    return report({
      status: "unprotected",
      error: openText,
      alert: "UNPROTECTED: reduce-only IOC attempts did not flatten the short. The exchange still shows a position. The next cycle will retry.",
      walletAvailableInr: wallet.available,
      marginMode,
      position,
    });
  };

  if (state.action === "halt-position") {
    let stillOpen = false;
    for (const position of positions) {
      if ((await emergencyClose(position)) !== "closed") stillOpen = true;
    }
    return report({
      status: stillOpen ? "unprotected" : "flattened",
      error: state.reason,
      alert: stillOpen ? "UNPROTECTED: account position was not confirmed flat. The next cycle will retry." : null,
      walletAvailableInr: wallet.available,
      marginMode,
      position: positions[0] ?? null,
      positionSize: stillOpen ? (positions[0]?.size ?? null) : 0,
    });
  }

  if (intent.kill && (state.action === "protected" || state.action === "needs-stop")) {
    return closeReport(
      state.position,
      "Kill switch flattened the short. GET /v2/positions confirmed size 0.",
      "Kill switch sent reduce-only IOC buys. The short is still open.",
    );
  }
  if (intent.kill) return report({ status: "killed", walletAvailableInr: wallet.available, marginMode });

  if (state.action === "needs-stop") {
    const restore =
      intent.symbol === state.position.symbol && intent.stopUsd && intent.stopUsd > 0
        ? intent.stopUsd
        : intent.heldSymbol === state.position.symbol && intent.heldStopUsd && intent.heldStopUsd > 0
          ? intent.heldStopUsd
          : null;
    if (!restore) return closeReport(state.position, "Open short had no stop to restore and was confirmed flat.", "Open short has no stop and the cover did not flatten it.");
    await call({
      method: "POST",
      path: "/v2/orders",
      body: protectionOrder({
        productId: state.position.productId,
        qty: Math.abs(state.position.size),
        stopPrice: priceString(restore, intent.tickSize),
        limitPrice: priceString(restore * (1 + intent.slippageBps / 10_000), intent.tickSize),
        kind: "stop_loss_order",
        clientOrderId: clientOrderId(intent.trialId, state.position.symbol, intent.cycleBucket, "stop"),
      }),
    });
    const checked = asList(await call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }))
      .map(parseOrder)
      .filter((row): row is RestingOrder => row != null);
    if (checked.some((order) => stopCoversPosition(order, state.position))) {
      return report({ status: "stop-restored", walletAvailableInr: wallet.available, marginMode, position: state.position });
    }
    return closeReport(
      state.position,
      "Restored stop was not confirmed live, and the short was then confirmed flat.",
      "Restored stop was not pending or open for the full size, and the short is still open.",
    );
  }

  if (state.action === "protected" || state.action === "skip-duplicate") {
    return report({
      status: state.action,
      walletAvailableInr: wallet.available,
      marginMode,
      position: state.action === "protected" ? state.position : null,
    });
  }

  if (!intent.entriesAllowed) return report({ status: "entries-blocked", walletAvailableInr: wallet.available, marginMode });
  if (!intent.riskApproved || !intent.symbol || intent.productId == null || intent.entryUsd == null || intent.stopUsd == null) {
    return report({
      status: "risk-rejected",
      error: "Risk engine did not approve an entry. No order was sent.",
      walletAvailableInr: wallet.available,
      marginMode,
    });
  }
  const productId = intent.productId;

  const ready = accountReadyForNewEntry({ marginMode, positions, orders });
  if (!ready.ok) {
    return report({
      status: "blocked",
      error: marginMode == null && marginError ? marginError : ready.error,
      walletAvailableInr: wallet.available,
      marginMode,
    });
  }

  const product = liveProductAllowed({
    apiBase: intent.apiBase,
    settlingAsset: intent.settlingAsset,
    quotingAsset: intent.quotingAsset,
    contractType: intent.contractType,
    notionalType: intent.notionalType,
    tradable: intent.tradable,
    tradableReason: intent.tradableReason,
  });
  if (!product.ok) return report({ status: "blocked", error: product.error, walletAvailableInr: wallet.available, marginMode });

  if (!loss.measured) {
    return report({
      status: "blocked",
      error: loss.reason,
      walletAvailableInr: wallet.available,
      marginMode,
    });
  }
  if (loss.breached) {
    return report({
      status: "daily-loss",
      error: `Daily loss ${loss.lossInr.toFixed(2)} INR has reached 3% of the available balance captured at arm time.`,
      walletAvailableInr: wallet.available,
      marginMode,
    });
  }

  const leverage = liveLeverage({ configuredCap: intent.configuredLeverageCap, exchangeCap: intent.exchangeLeverageCap });
  const sized = sizeIsolatedShort({
    availableInr: wallet.available,
    leverage,
    entryUsd: intent.entryUsd,
    stopUsd: intent.stopUsd,
    contractValue: intent.contractValue ?? 0,
    feeRate: intent.feeRate,
    fundingRate: intent.fundingRate,
    minQty: intent.minQty,
    maxQty: intent.maxQty,
    riskApprovedQty: intent.riskApprovedQty,
  });
  if ("error" in sized) {
    return report({ status: "blocked", error: sized.error, walletAvailableInr: wallet.available, marginMode });
  }

  const existing = await call({ method: "GET", path: `/v2/orders/client_order_id/${entryId}` });
  if (existing && typeof existing === "object" && (existing as { id?: unknown }).id != null) {
    return report({
      status: "skip-duplicate",
      walletAvailableInr: wallet.available,
      marginMode,
      marginInr: sized.marginInr,
      plannedLossInr: sized.plannedLossInr,
      leverage: sized.leverage,
    });
  }

  const currentLeverage = readLeverage(
    await call({ method: "GET", path: `/v2/products/${intent.productId}/orders/leverage` }),
  );
  if (currentLeverage !== sized.leverage) {
    await call({
      method: "POST",
      path: `/v2/products/${intent.productId}/orders/leverage`,
      body: { leverage: String(sized.leverage) },
    });
  }

  const sellLimit = intent.entryUsd * (1 - intent.slippageBps / 10_000);
  const entry = await call({
    method: "POST",
    path: "/v2/orders",
    body: entryOrder({
      productId: intent.productId,
      qty: sized.qty,
      limitPrice: priceString(sellLimit, intent.tickSize),
      clientOrderId: entryId ?? "missing",
    }),
  });
  const got = filledQty(entry);
  if (got < 1) {
    return report({
      status: "unfilled",
      walletAvailableInr: wallet.available,
      marginMode,
      marginInr: sized.marginInr,
      notionalInr: sized.notionalInr,
      plannedLossInr: sized.plannedLossInr,
      leverage: sized.leverage,
      feesInr: sized.feesInr,
      fundingInr: sized.fundingInr,
    });
  }

  await call({
    method: "POST",
    path: "/v2/orders",
    body: protectionOrder({
      productId: intent.productId,
      qty: got,
      stopPrice: priceString(intent.stopUsd, intent.tickSize),
      limitPrice: priceString(intent.stopUsd * (1 + intent.slippageBps / 10_000), intent.tickSize),
      kind: "stop_loss_order",
      clientOrderId: clientOrderId(intent.trialId, intent.symbol, intent.cycleBucket, "stop"),
    }),
  });
  const liveOrders = asList(await call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }))
    .map(parseOrder)
    .filter((row): row is RestingOrder => row != null);
  const covered = liveOrders.some((order) => stopCoversPosition(order, { productId, size: -got }));
  if (!covered) {
    const closed = await emergencyClose({
      productId,
      symbol: intent.symbol,
      size: -got,
      marginMode: "isolated",
      entryPrice: intent.entryUsd,
      markPrice: null,
      contractValue: intent.contractValue,
      realizedPnl: 0,
      unrealizedPnl: 0,
      realizedFunding: 0,
    });
    return report({
      status: closed === "closed" ? "flattened" : "unprotected",
      error:
        closed === "closed"
          ? "Stop was not confirmed for the filled size. The short was then confirmed flat."
          : "Stop was not confirmed for the filled size, and the short is still open.",
      alert:
        closed === "closed"
          ? null
          : "UNPROTECTED: filled short has no live stop and the cover did not flatten it. The next cycle will retry.",
      walletAvailableInr: wallet.available,
      marginMode,
      leverage: sized.leverage,
      positionSize: closed === "closed" ? 0 : -got,
      positionSymbol: intent.symbol,
    });
  }

  if (intent.takeProfitUsd != null && intent.takeProfitUsd < intent.entryUsd) {
    try {
      await call({
        method: "POST",
        path: "/v2/orders",
        body: protectionOrder({
          productId: intent.productId,
          qty: got,
          stopPrice: priceString(intent.takeProfitUsd, intent.tickSize),
          limitPrice: priceString(intent.takeProfitUsd, intent.tickSize),
          kind: "take_profit_order",
          clientOrderId: clientOrderId(intent.trialId, intent.symbol, intent.cycleBucket, "tp"),
        }),
      });
    } catch {
      // A missed target does not remove a stop that GET already confirmed.
    }
  }

  return report({
    status: "protected",
    walletAvailableInr: wallet.available,
    marginMode,
    marginInr: sized.marginInr,
    notionalInr: sized.notionalInr,
    plannedLossInr: sized.plannedLossInr,
    leverage: sized.leverage,
    feesInr: sized.feesInr,
    fundingInr: sized.fundingInr,
    positionSize: -got,
    positionSymbol: intent.symbol,
  });
}
