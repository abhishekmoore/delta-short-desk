import { clientOrderId, entryOrder, flattenOrder, protectionOrder, stableStopClientId } from "./orders.ts";
import { liveProductAllowed } from "./product.ts";
import {
  accountReadyForNewEntry,
  parseOrder,
  parsePosition,
  readMarginedBook,
  readOrderBook,
  reconcile,
  stopCoversPosition,
  type ExchangePosition,
  type RestingOrder,
} from "./reconcile.ts";
import { ACCOUNT_MARGIN_PATH, ACCOUNT_PREFERENCES_PATH, marginModeFromSubaccounts } from "./margin.ts";
import { liveLeverage, measureDailyLoss, sizeIsolatedShort } from "./size.ts";
import { classifyLedger, parseTransactionPage, LOSS_GUARD_UNAVAILABLE, type LedgerRow } from "./ledger.ts";
import { inrMarkPnl } from "./accounting.ts";
import { feeAndFundingUsable, sizingLimits, type LiveRiskPolicy } from "./risk-policy.ts";
import { noteLossGuard } from "./guard-status.ts";
import { coverLimitPrice, closeAlreadyWorking } from "./safety.ts";
import { TRIAL_EXPIRED_ALERT } from "./gate.ts";
import { selectInrFuturesWallet, type FuturesWallet } from "./wallet.ts";
import { tickerTimeMs } from "../math.ts";

export const ORDER_LIST_QUERY = "states=open,pending&page_size=100";
export const KILL_ATTEMPTS = 3;
export const KILL_BOOK_UNREADABLE = "KILL LATCHED — CLOSE NOT SENT — ORDER BOOK UNREADABLE";
export const TRIAL_LOSS_BOOK_UNREADABLE = "TRIAL LOSS LIMIT — CLOSE NOT SENT — ORDER BOOK UNREADABLE";
export const TRIAL_LOSS_BOOK_TRUNCATED = "TRIAL LOSS LIMIT — CLOSE NOT SENT — ORDER BOOK TRUNCATED";
export const TRIAL_LOSS_CONFIRMED_FLAT = "Trial loss limit was reached. GET /v2/positions confirmed size 0.";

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
  armedAt: number;
  /** Production live pass requires fresh position and mark-price snapshots before risk decisions. */
  requireFreshPositionData?: boolean;
  heldProductId?: number | null;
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
  /** Set by the live pass when the one-hour trial clock has passed. Management continues. */
  trialExpired?: boolean;
  /** Re-read immediately before an entry POST. True means kill or release won. */
  killLatched?: () => Promise<boolean>;
  /**
   * Same worker-lease renew used before a live post. False or a throw blocks
   * the take-profit. It does not take the inflight slot the stop just claimed.
   */
  holdLease?: () => Promise<boolean>;
  /** Outage path must pass "manual" so a missing stop price does not flatten. */
  onMissingStop?: "flatten" | "manual";
  /** Null blocks new entries. It does not flatten and it does not skip stop management. */
  riskPolicy?: LiveRiskPolicy | null;
  /**
   * Known streak of consecutive losing closes, newest first.
   * Null or omitted means the streak cannot be measured. New entries are blocked.
   * The streak does not flatten an open position.
   */
  consecutiveLosingCloses?: number | null;
  shortGeneration?: number | null;
  authorizePost?: (input: {
    role: "entry" | "stop" | "flat";
    clientOrderId: string;
    productId: number;
    productSymbol: string;
    attempt: number;
    stopPriceUsd?: number | null;
  }) => Promise<boolean>;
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
  inrPerUsd: number | null;
  marginMode: string | null;
  entryUsd: number | null;
  stopUsd: number | null;
  takeProfitUsd: number | null;
  realizedPnlUsd: number | null;
  unrealizedPnlUsd: number | null;
  positionSymbol: string | null;
  positionSize: number | null;
  positionConfirmed: boolean;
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

function decimals(tick: number): number {
  const [mantissa, exponentText] = tick.toString().toLowerCase().split("e");
  const fractionalDigits = mantissa.includes(".")
    ? mantissa.length - mantissa.indexOf(".") - 1
    : 0;
  const exponent = exponentText == null ? 0 : Number(exponentText);
  return Math.max(0, fractionalDigits - exponent);
}

function priceString(value: number, tick: number | null): string {
  const snapped = tick && tick > 0 ? Math.round(value / tick) * tick : value;
  const places = tick && tick > 0 ? Math.min(8, decimals(tick)) : 8;
  return snapped.toFixed(places).replace(/\.?0+$/, "");
}

function filledQty(order: unknown): number | "unknown" {
  if (!order || typeof order !== "object" || Array.isArray(order)) return "unknown";
  const row = order as Record<string, unknown>;
  if (!("size" in row) || !("unfilled_size" in row)) return "unknown";
  const size = Number(row.size);
  const unfilled = Number(row.unfilled_size);
  if (!Number.isFinite(size) || !Number.isFinite(unfilled)) return "unknown";
  if (size < 0 || unfilled < 0 || unfilled > size + 1e-9) return "unknown";
  return Math.max(0, size - unfilled);
}

function openLoss(
  positions: ExchangePosition[],
  armedAvailableInr: number,
  inrPerUsd: number | null,
  alertFrac: number | null,
  knownContract: (position: ExchangePosition) => { quotingAsset: string; settlingAsset: string } | null,
  contractValueFor: (position: ExchangePosition) => number | null,
): { value: number | null; alert: string | null } {
  const open = positions.filter((position) => position.size !== 0);
  if (open.length === 0) return { value: 0, alert: null };
  let sum = 0;
  for (const position of open) {
    const identified = knownContract(position);
    const quotingAsset = position.quotingAsset ?? identified?.quotingAsset ?? null;
    const settlingAsset = position.settlingAsset ?? identified?.settlingAsset ?? null;
    const marked = inrMarkPnl({
      size: position.size,
      contractValue: position.contractValue ?? contractValueFor(position),
      entry: position.entryPrice,
      mark: position.markPrice,
      quotingAsset,
      settlingAsset,
      inrPerUsd,
      positionRealizedPnl: position.realizedPnl,
      positionUnrealizedPnl: position.unrealizedPnl,
    });
    if (marked.inr == null) {
      return {
        value: null,
        alert: marked.reason ?? "UNMEASURED: open mark PnL is unavailable. Position pnl fields were not added. No new entry.",
      };
    }
    sum += marked.inr;
  }
  const drawdown = Math.max(0, -sum);
  if (
    alertFrac != null &&
    Number.isFinite(alertFrac) &&
    alertFrac > 0 &&
    armedAvailableInr > 0 &&
    drawdown >= armedAvailableInr * alertFrac
  ) {
    const percent = (alertFrac * 100).toFixed(2);
    return {
      value: sum,
      alert: `DAILY LOSS: computed open loss is ${drawdown.toFixed(2)} INR, at or past ${percent}% of armed available. No new entry. This check does not force-close. The next cycle keeps managing the short.`,
    };
  }
  return { value: sum, alert: null };
}

function readLeverage(body: unknown): number | null {
  if (!body || typeof body !== "object") return null;
  const value = Number((body as { leverage?: unknown }).leverage);
  return Number.isFinite(value) ? value : null;
}

/** Real-time position read. An empty list is flat. A bad row or a non-list is unknown, not flat. */
function signedSize(body: unknown): number | null {
  if (Array.isArray(body)) {
    if (body.length === 0) return 0;
    let size = 0;
    for (const row of body) {
      if (!row || typeof row !== "object" || Array.isArray(row) || !("size" in row)) return null;
      const one = Number((row as { size?: unknown }).size);
      if (!Number.isFinite(one)) return null;
      size += one;
    }
    return size;
  }
  if (body && typeof body === "object" && "size" in body) {
    const size = Number((body as { size?: unknown }).size);
    return Number.isFinite(size) ? size : null;
  }
  return null;
}

/**
 * One armed cycle. Positions and resting orders are read before the wallet and
 * margin endpoints. Those two can block a new entry. They cannot skip management
 * of a position that was already read. An unreadable position book is not flat.
 * A rejected proposal never calls POST /v2/orders.
 * A stop is protected only after GET /v2/orders shows pending or open for the filled size.
 * A kill is flattened only after GET /v2/positions?product_id= shows no short.
 */
export async function runLiveSession(exchange: LiveExchange, intent: LiveIntent): Promise<LiveReport> {
  const sent: LiveCall[] = [];
  const call = async (input: LiveCall) => {
    sent.push(input);
    return unwrap(await exchange.call(input));
  };
  const callRaw = async (input: LiveCall): Promise<unknown> => {
    sent.push(input);
    return exchange.call(input);
  };
  let bookAlert: string | null = null;
  let bookOpenPnl: number | null = null;
  let walletLossInr: number | null = null;
  let sawPositions = false;
  const report = (patch: Partial<LiveReport> & { status: string; error?: string | null }): LiveReport => {
    const position = patch.position ?? null;
    const baseAlert = "alert" in patch ? (patch.alert ?? null) : bookAlert;
    const alert =
      intent.trialExpired && !(baseAlert ?? "").includes("TRIAL EXPIRED")
        ? baseAlert
          ? `${baseAlert} ${TRIAL_EXPIRED_ALERT}`
          : TRIAL_EXPIRED_ALERT
        : baseAlert;
    return {
      ordersSent: sent.filter((item) => item.method !== "GET"),
      status: patch.status,
      error: patch.error ?? null,
      alert,
      walletAvailableInr: patch.walletAvailableInr ?? null,
      marginInr: patch.marginInr ?? null,
      notionalInr: patch.notionalInr ?? null,
      plannedLossInr: patch.plannedLossInr ?? null,
      leverage: patch.leverage ?? null,
      feesInr: patch.feesInr ?? null,
      fundingInr: patch.fundingInr ?? null,
      openPnlInr: patch.openPnlInr !== undefined ? patch.openPnlInr : bookOpenPnl,
      walletLossInr: patch.walletLossInr !== undefined ? patch.walletLossInr : walletLossInr,
      inrPerUsd: intent.riskPolicy?.inrPerUsd ?? null,
      marginMode: patch.marginMode ?? null,
      entryUsd: patch.entryUsd ?? intent.entryUsd,
      stopUsd: patch.stopUsd ?? intent.stopUsd,
      takeProfitUsd: patch.takeProfitUsd ?? intent.takeProfitUsd,
      realizedPnlUsd: null,
      unrealizedPnlUsd: null,
      positionSymbol: patch.positionSymbol ?? position?.symbol ?? null,
      positionSize: patch.positionSize !== undefined ? patch.positionSize : (position?.size ?? (sawPositions ? 0 : null)),
      positionConfirmed: patch.positionConfirmed ?? sawPositions,
      position,
    };
  };

  const unknownBook = (error: string): LiveReport => {
    noteLossGuard("unavailable");
    return report({
      status: "unconfirmed",
      error,
      alert: "CRITICAL: exchange positions are unknown. The book was not treated as flat. No order was sent.",
      positionConfirmed: false,
      positionSize: null,
      marginMode: null,
    });
  };

  let positions: ExchangePosition[];
  try {
    const book = readMarginedBook(await call({ method: "GET", path: "/v2/positions/margined" }));
    if (!book.ok) return unknownBook(book.reason);
    positions = book.positions;
  } catch (error) {
    return unknownBook(
      error instanceof Error
        ? `${error.message} Positions were not read. The book was not treated as flat.`
        : "Position read failed. The book was not treated as flat.",
    );
  }
  sawPositions = true;

  if (intent.requireFreshPositionData) {
    const refreshed: ExchangePosition[] = [];
    const knownById = new Map(positions.map((position) => [position.productId, position]));
    const candidateIds = [...new Set([
      ...positions.map((position) => position.productId),
      ...(intent.heldProductId != null ? [intent.heldProductId] : []),
      ...(intent.productId != null ? [intent.productId] : []),
    ])];
    for (const productId of candidateIds) {
      const position = knownById.get(productId);
      const symbol = position?.symbol ??
        (productId === intent.heldProductId ? intent.heldSymbol : null) ??
        (productId === intent.productId ? intent.symbol : null);
      if (!symbol) return unknownBook("A real-time position candidate has no verified product symbol. No order was sent.");
      try {
        const rawPosition = await call({
          method: "GET",
          path: "/v2/positions",
          query: `product_id=${productId}`,
        });
        const size = signedSize(rawPosition);
        if (size == null) return unknownBook(`Real-time position for ${symbol} was unreadable. No order was sent.`);
        if (size === 0) continue;
        if (!position) {
          return unknownBook(`Real-time API shows exposure in ${symbol}, but the margined book has no matching position details. No order was sent.`);
        }
        const knownPosition = position;
        const row = Array.isArray(rawPosition) ? rawPosition[0] : rawPosition;
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          return unknownBook(`Real-time position details for ${knownPosition.symbol} were unreadable. No order was sent.`);
        }
        const entry = Number((row as Record<string, unknown>).entry_price);
        if (!Number.isFinite(entry) || !(entry > 0)) {
          return unknownBook(`Real-time entry price for ${knownPosition.symbol} was missing. No order was sent.`);
        }
        const rawTicker = await call({ method: "GET", path: `/v2/tickers/${encodeURIComponent(knownPosition.symbol)}` });
        if (!rawTicker || typeof rawTicker !== "object" || Array.isArray(rawTicker)) {
          return unknownBook(`Live mark ticker for ${knownPosition.symbol} was unreadable. No order was sent.`);
        }
        const ticker = rawTicker as Record<string, unknown>;
        const mark = Number(ticker.mark_price);
        const timestamp = Number(ticker.timestamp);
        const timestampMs = Number.isFinite(timestamp) ? tickerTimeMs(timestamp) : Number.NaN;
        const age = intent.now - timestampMs;
        if (
          !Number.isFinite(mark) || !(mark > 0) ||
          !Number.isFinite(age) || age < -5_000 || age > 10_000
        ) {
          return unknownBook(`Live mark ticker for ${knownPosition.symbol} is missing or stale. No order was sent.`);
        }
        refreshed.push({ ...knownPosition, size, entryPrice: entry, markPrice: mark });
      } catch {
        return unknownBook(`Real-time position or mark-price read failed for ${symbol}. No order was sent.`);
      }
    }
    positions = refreshed;
  }

  let orderBook: ReturnType<typeof readOrderBook> | null = null;
  try {
    orderBook = readOrderBook(await call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }));
  } catch {
    orderBook = null;
  }

  let wallet: FuturesWallet | null = null;
  let walletError: string | null = null;
  try {
    const selected = selectInrFuturesWallet(await call({ method: "GET", path: "/v2/wallet/balances" }), intent.riskPolicy?.inrPerUsd ?? null);
    if ("error" in selected) walletError = selected.error;
    else wallet = selected;
  } catch (error) {
    walletError = error instanceof Error ? error.message : "Wallet read failed.";
  }
  let marginMode: string | null = null;
  let marginError: string | null = null;
  if (wallet) {
    try {
      const subAccounts = await call({ method: "GET", path: ACCOUNT_MARGIN_PATH });
      const preferences = await call({ method: "GET", path: ACCOUNT_PREFERENCES_PATH });
      const resolvedMode = marginModeFromSubaccounts(
        subAccounts,
        wallet.userId,
        preferences,
        process.env.DELTA_MARGIN_MODE_MANUAL_CONFIRMATION,
      );
      if ("marginMode" in resolvedMode) marginMode = resolvedMode.marginMode;
      else marginError = resolvedMode.error;
    } catch (error) {
      marginError = error instanceof Error ? error.message : "Margin mode read failed.";
    }
  } else {
    marginError = walletError;
  }
  const availableInr = wallet?.available ?? null;
  const ledgerRows: LedgerRow[] = [];
  let ledger: { complete: true; tradingInr: number; externalInr: number; signedSumInr: number } | { complete: false; reason: string } = {
    complete: false,
    reason: `Wallet transaction history could not be read. ${LOSS_GUARD_UNAVAILABLE}`,
  };
  if (!wallet) {
    ledger = {
      complete: false,
      reason: `Wallet asset is unknown, so transaction amounts were not treated as INR. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  } else try {
    let after: string | null = null;
    let settled = false;
    for (let page = 0; page < 20; page += 1) {
      const cursor = after ? `&after=${encodeURIComponent(after)}` : "";
      const raw = await callRaw({
        method: "GET",
        path: "/v2/wallet/transactions",
        query: `start_time=${Math.floor(intent.armedAt * 1000)}&end_time=${Math.floor(intent.now * 1000)}&page_size=100${cursor}`,
      });
      const parsed = parseTransactionPage(raw);
      if (!parsed.ok) {
        ledger = { complete: false, reason: parsed.reason };
        settled = true;
        break;
      }
      ledgerRows.push(...parsed.rows);
      if (!parsed.after) {
        const classified = classifyLedger(ledgerRows, { asset: wallet.asset, assetId: wallet.assetId });
        ledger = classified.complete ? classified : { complete: false, reason: classified.reason };
        settled = true;
        break;
      }
      after = parsed.after;
    }
    if (!settled) {
      ledger = {
        complete: false,
        reason: `Wallet transaction history is still paginated after 20 pages. ${LOSS_GUARD_UNAVAILABLE}`,
      };
    }
  } catch {
    ledger = {
      complete: false,
      reason: `Wallet transaction history could not be read. ${LOSS_GUARD_UNAVAILABLE}`,
    };
  }
  const policy = intent.riskPolicy ?? null;
  const marked = openLoss(
    positions,
    intent.armedAvailableInr,
    policy?.inrPerUsd ?? null,
    policy?.openMarkAlertFrac ?? null,
    (position) => {
      const quoting = intent.quotingAsset.trim().toUpperCase();
      const settling = intent.settlingAsset.trim().toUpperCase();
      if (position.symbol !== intent.symbol || (quoting !== "USD" && quoting !== "INR") || quoting !== settling) return null;
      return { quotingAsset: quoting, settlingAsset: settling };
    },
    (position) =>
      intent.productId === position.productId && intent.symbol === position.symbol &&
      intent.contractValue != null && intent.contractValue > 0
        ? intent.contractValue
        : null,
  );
  bookOpenPnl = marked.value;
  const drawdownLossInr =
    policy && Number.isFinite(intent.armedAvailableInr) && intent.armedAvailableInr > 0
      ? intent.armedAvailableInr * policy.maxDrawdownFrac
      : null;
  const loss = measureDailyLoss({
    armedAvailableInr: intent.armedAvailableInr,
    armedTotalInr: intent.armedTotalInr,
    currentTotalInr: wallet?.total ?? null,
    openPnlInr: marked.value,
    ledger,
    dailyLossInr: policy?.dailyLossInr ?? null,
    drawdownLossInr,
  });
  noteLossGuard(loss.guard);
  walletLossInr = loss.measured ? loss.lossInr : null;
  const trialLossBreached = loss.measured && loss.breached;
  const openLossAloneBreached = loss.measured && loss.source === "open-mark" && loss.breached;
  if (!loss.measured) bookAlert = loss.reason;
  else if (marked.alert && !trialLossBreached) bookAlert = marked.alert;
  else if (trialLossBreached) {
    bookAlert = `Trial loss ${loss.lossInr.toFixed(2)} INR has reached the configured limit ${loss.limitInr.toFixed(2)} (${loss.source === "open-mark" ? "open mark only; the ledger did not confirm the wallet" : "trading ledger plus open mark"}). No new entry. A gap, a rejected close, or an unreadable book can lose more.`;
  }
  if (orderBook == null || !orderBook.ok || orderBook.truncated) {
    const open = positions.find((position) => position.size !== 0) ?? null;
    if (intent.kill) {
      return report({
        status: "kill-latched",
        error: KILL_BOOK_UNREADABLE,
        alert: KILL_BOOK_UNREADABLE,
        walletAvailableInr: availableInr,
        marginMode,
        position: open,
        positionSize: open ? open.size : null,
        positionSymbol: open?.symbol ?? null,
        positionConfirmed: Boolean(open),
      });
    }
    if (trialLossBreached && open) {
      const phrase = orderBook != null && orderBook.ok && orderBook.truncated ? TRIAL_LOSS_BOOK_TRUNCATED : TRIAL_LOSS_BOOK_UNREADABLE;
      return report({
        status: "unprotected",
        error: phrase,
        alert: phrase,
        walletAvailableInr: availableInr,
        marginMode,
        position: open,
        positionSize: open.size,
        positionSymbol: open.symbol,
        positionConfirmed: true,
      });
    }
    if (orderBook == null || !orderBook.ok) {
      const reason = orderBook && !orderBook.ok ? orderBook.reason : "Open orders could not be read.";
      return report({
        status: open ? "unprotected" : "blocked",
        error: `${reason} No new entry, stop, or close was sent.`,
        alert: open
          ? `UNPROTECTED: order book is unknown. Remaining size ${open.size}. CRITICAL: human intervention required. No stop or close was sent. The next cycle will retry.`
          : "CRITICAL: order book is unknown. No new entry was sent. Human intervention required.",
        walletAvailableInr: availableInr,
        marginMode,
        position: open,
        positionSize: open ? open.size : 0,
        positionSymbol: open?.symbol ?? null,
        positionConfirmed: true,
      });
    }
    return report({
      status: open ? "unprotected" : "blocked",
      error: "Open-order page returned 100 rows. Refusing to enter, flatten, or call a stop confirmed.",
      alert: open ? "UNPROTECTED: order list was truncated, so the short was not confirmed covered or flat." : null,
      walletAvailableInr: availableInr,
      marginMode,
      position: open,
    });
  }
  const orders = orderBook.orders;
  const entryId = intent.symbol ? clientOrderId(intent.trialId, intent.symbol, intent.cycleBucket, "entry") : null;
  const clientOrderIdForPosition = (position: { productId: number; symbol: string }): string =>
    clientOrderId(intent.trialId, position.symbol, intent.cycleBucket, "stop");
  const stopClientId = (position: { productId: number; symbol: string }): string =>
    intent.shortGeneration != null && intent.shortGeneration > 0
      ? stableStopClientId(intent.trialId, position.productId, intent.shortGeneration)
      : clientOrderIdForPosition(position);

  const stopHint = (position: ExchangePosition): number | null => {
    // A stop already bound to an open generation is authoritative. A fresh
    // proposal for the same symbol must never silently move that stop.
    if (intent.heldSymbol === position.symbol && intent.heldStopUsd && intent.heldStopUsd > 0) return intent.heldStopUsd;
    if (intent.symbol === position.symbol && intent.stopUsd && intent.stopUsd > 0) return intent.stopUsd;
    return null;
  };
  const expectedStopFor = (position: ExchangePosition): { clientOrderId: string; stopPrice: number; limitPrice: number } | null => {
    const stopPrice = stopHint(position);
    if (stopPrice == null || intent.tickSize == null || !(intent.tickSize > 0)) return null;
    const limitPrice = Number(priceString(stopPrice * (1 + intent.slippageBps / 10_000), intent.tickSize));
    if (!Number.isFinite(limitPrice) || !(limitPrice > 0)) return null;
    const clientOrderId = intent.shortGeneration != null && intent.shortGeneration > 0
      ? stableStopClientId(intent.trialId, position.productId, intent.shortGeneration)
      : clientOrderIdForPosition(position);
    return { clientOrderId, stopPrice, limitPrice };
  };
  const state = reconcile({
    positions,
    orders,
    entryClientId: entryId,
    expectedStop: positions.length === 1 ? expectedStopFor(positions[0]) : null,
  });

  const readBook = async (): Promise<{ ok: true; truncated: boolean; orders: RestingOrder[] } | { ok: false; truncated: false; orders: [] }> => {
    try {
      const book = readOrderBook(await call({ method: "GET", path: "/v2/orders", query: ORDER_LIST_QUERY }));
      if (!book.ok) return { ok: false, truncated: false, orders: [] };
      return { ok: true, truncated: book.truncated, orders: book.orders };
    } catch {
      return { ok: false, truncated: false, orders: [] };
    }
  };

  const readExposure = async (
    productId: number,
  ): Promise<{ size: number; mark: number | null; entry: number | null } | "flat" | "unknown"> => {
    try {
      const body = await call({ method: "GET", path: "/v2/positions", query: `product_id=${productId}` });
      const size = signedSize(body);
      if (size == null) return "unknown";
      if (size === 0) return "flat";
      const row = Array.isArray(body)
        ? body.find((item) => {
            const parsed = parsePosition(item);
            return parsed?.productId === productId;
          })
        : body;
      const parsed = parsePosition(row);
      return { size, mark: parsed?.markPrice ?? null, entry: parsed?.entryPrice ?? null };
    } catch {
      return "unknown";
    }
  };

  const allowPost = async (
    role: "entry" | "stop" | "flat",
    postClientId: string,
    productId: number,
    productSymbol: string,
    attempt: number,
  ): Promise<boolean> => {
    if (!intent.authorizePost) return true;
    try {
      return await intent.authorizePost({
        role,
        clientOrderId: postClientId,
        productId,
        productSymbol,
        attempt,
        stopPriceUsd: role === "entry" ? intent.stopUsd : null,
      });
    } catch {
      return false;
    }
  };

  /**
   * Reduce-only limit IOC. Not a market order and not a liquidation.
   * Before every attempt the position size is read again. A timeout does not
   * justify another order until that read returns. A resting reduce-only buy
   * blocks a duplicate. After three attempts an open size stays UNPROTECTED.
   */
  const emergencyClose = async (
    position: ExchangePosition,
  ): Promise<{ state: "closed" | "open"; remaining: number | null }> => {
    let remaining: number | null = position.size;
    let entry = position.entryPrice;
    let mark = position.markPrice;
    // Exit limits must be aligned to the held contract's own tick size.
    if (intent.tickSize == null || !(intent.tickSize > 0)) return { state: "open", remaining };
    for (let attempt = 1; attempt <= KILL_ATTEMPTS; attempt += 1) {
      const seen = await readExposure(position.productId);
      if (seen === "unknown") return { state: "open", remaining };
      if (seen === "flat") return { state: "closed", remaining: 0 };
      if (seen.size > 0) return { state: "open", remaining: seen.size };
      remaining = seen.size;
      if (seen.entry != null) entry = seen.entry;
      if (seen.mark != null) mark = seen.mark;
      const book = await readBook();
      if (!book.ok || book.truncated) return { state: "open", remaining };
      if (closeAlreadyWorking(book.orders, position.productId)) continue;
      const priced = coverLimitPrice({
        attempt,
        entryUsd: entry,
        stopUsd: stopHint(position),
        markUsd: mark,
        slippageBps: intent.slippageBps,
      });
      if (priced == null) return { state: "open", remaining };
      const flatId = clientOrderId(intent.trialId, position.symbol, intent.cycleBucket, "flat", attempt);
      if (!(await allowPost("flat", flatId, position.productId, position.symbol, attempt))) return { state: "open", remaining };
      try {
        await call({
          method: "POST",
          path: "/v2/orders",
          body: flattenOrder({
            productId: position.productId,
            qty: Math.abs(seen.size),
            limitPrice: priceString(priced, intent.tickSize),
            clientOrderId: flatId,
          }),
        });
      } catch {
        // Timeout or rejection. The next loop reads the exchange before sending anything else.
      }
      const after = await readExposure(position.productId);
      if (after === "flat") return { state: "closed", remaining: 0 };
      if (after !== "unknown") {
        remaining = after.size;
        if (after.entry != null) entry = after.entry;
        if (after.mark != null) mark = after.mark;
      }
    }
    return { state: "open", remaining };
  };

  const unprotectedAlert = (remaining: number | null): string =>
    `UNPROTECTED: reduce-only IOC attempts did not flatten the short. Remaining size ${remaining ?? "unknown"}. CRITICAL: automatic closure failed. Human intervention required. This is not a liquidation. The next cycle will retry.`;

  const closeReport = async (
    position: ExchangePosition,
    closedText: string,
    openText: string,
  ): Promise<LiveReport> => {
    const closed = await emergencyClose(position);
    if (closed.state === "closed") {
      return report({
        status: "flattened",
        error: closedText,
        alert: null,
        walletAvailableInr: availableInr,
        marginMode,
        position: null,
        positionSize: 0,
        positionSymbol: null,
      });
    }
    return report({
      status: "unprotected",
      error: openText,
      alert: unprotectedAlert(closed.remaining),
      walletAvailableInr: availableInr,
      marginMode,
      position,
      positionSize: closed.remaining ?? position.size,
      positionSymbol: position.symbol,
    });
  };

  const confirmStop = async (
    position: ExchangePosition,
  ): Promise<"covered" | "absent" | "unknown"> => {
    const readable = (
      book: { ok: true; truncated: boolean; orders: RestingOrder[] } | { ok: false; truncated: false; orders: [] },
    ): book is { ok: true; truncated: false; orders: RestingOrder[] } => book.ok && !book.truncated;
    const first = await readBook();
    const expected = expectedStopFor(position);
    if (!expected) return "unknown";
    if (readable(first) && first.orders.some((order) => stopCoversPosition(order, position, expected))) return "covered";
    const stopId = stopClientId(position);
    try {
      const parsed = parseOrder(await call({ method: "GET", path: `/v2/orders/client_order_id/${stopId}` }));
      if (parsed && stopCoversPosition(parsed, position, expected)) return "covered";
    } catch {
      // A failed lookup does not prove the stop is absent.
    }
    const second = await readBook();
    if (readable(second) && second.orders.some((order) => stopCoversPosition(order, position, expected))) return "covered";
    // One unknown or truncated book read preserves uncertainty, even if the other list is empty.
    if (!readable(first) || !readable(second)) return "unknown";
    return "absent";
  };

  const ensureStop = async (
    position: ExchangePosition,
    stopUsd: number,
  ): Promise<"covered" | "absent" | "unknown"> => {
    if (intent.tickSize == null || !(intent.tickSize > 0)) return "unknown";
    const stopId = stopClientId(position);
    if (!(await allowPost("stop", stopId, position.productId, position.symbol, 0))) return "unknown";
    try {
      await call({
        method: "POST",
        path: "/v2/orders",
        body: protectionOrder({
          productId: position.productId,
          qty: Math.abs(position.size),
          stopPrice: priceString(stopUsd, intent.tickSize),
          limitPrice: priceString(stopUsd * (1 + intent.slippageBps / 10_000), intent.tickSize),
          kind: "stop_loss_order",
          clientOrderId: stopId,
        }),
      });
    } catch {
      // A timeout is not a rejection. confirmStop reads the book before any other order.
    }
    return confirmStop(position);
  };

  const finishProtection = async (
    position: ExchangePosition,
    outcome: "covered" | "absent" | "unknown",
    coveredStatus: "protected" | "stop-restored",
    extra: Partial<LiveReport> = {},
  ): Promise<LiveReport> => {
    if (outcome === "covered") {
      return report({
        ...extra,
        status: coveredStatus,
        walletAvailableInr: availableInr,
        marginMode,
        position,
        positionSize: position.size,
        positionSymbol: position.symbol,
      });
    }
    if (outcome === "unknown") {
      return report({
        ...extra,
        status: "unprotected",
        error: "Stop confirmation could not be read. No second stop and no close were sent.",
        alert: `UNPROTECTED: stop outcome is unknown. Remaining size ${position.size}. CRITICAL: human intervention required. The next cycle will retry.`,
        walletAvailableInr: availableInr,
        marginMode,
        position,
        positionSize: position.size,
        positionSymbol: position.symbol,
      });
    }
    return closeReport(
      position,
      "Stop was not confirmed for the filled size. The short was then confirmed flat.",
      "Stop was not confirmed for the filled size, and the short is still open.",
    );
  };

  const flattenOpen = async (open: ExchangePosition[], closedText: string): Promise<LiveReport> => {
    const leftovers: { symbol: string; size: number }[] = [];
    for (const position of open) {
      const closed = await emergencyClose(position);
      if (closed.state !== "closed") leftovers.push({ symbol: position.symbol, size: closed.remaining ?? position.size });
    }
    if (leftovers.length === 0) {
      return report({
        status: "flattened",
        error: closedText,
        alert: null,
        walletAvailableInr: availableInr,
        marginMode,
        positionSize: 0,
        positionSymbol: null,
        position: null,
      });
    }
    const summary = leftovers.map((row) => `${row.symbol} ${row.size}`).join(", ");
    return report({
      status: "unprotected",
      error: `Open exposure remains after reduce-only IOC attempts: ${summary}.`,
      alert: `UNPROTECTED: remaining ${summary}. CRITICAL: automatic closure failed. Human intervention required. This is not a liquidation. The next cycle will retry.`,
      walletAvailableInr: availableInr,
      marginMode,
      position: open[0] ?? null,
      positionSymbol: leftovers.map((row) => row.symbol).join(","),
      positionSize: leftovers.reduce((sum, row) => sum + row.size, 0),
    });
  };

  if (intent.kill || state.action === "halt-position") {
    const open = positions.filter((position) => position.size !== 0);
    if (open.length === 0) {
      return report({
        status: intent.kill ? "killed" : "flattened",
        walletAvailableInr: availableInr,
        marginMode,
        positionSize: 0,
        alert: null,
      });
    }
    return flattenOpen(
      open,
      intent.kill
        ? "Kill switch flattened every open position. GET /v2/positions confirmed size 0."
        : "Exchange exposure was flattened after GET /v2/positions confirmed size 0.",
    );
  }

  if (trialLossBreached && loss.measured) {
    const open = positions.filter((position) => position.size !== 0);
    if (open.length > 0) {
      return flattenOpen(
        open,
        openLossAloneBreached
          ? `Open-position mark loss alone reached the configured loss limit of ${loss.limitInr.toFixed(2)} INR. Reduce-only closure was confirmed flat.`
          : TRIAL_LOSS_CONFIRMED_FLAT,
      );
    }
  }

  if (state.action === "needs-stop") {
    const restore = stopHint(state.position);
    if (!restore || (intent.onMissingStop === "manual" && !stopHint(state.position))) {
      if (intent.onMissingStop === "manual") {
        return report({
          status: "unprotected",
          error: "Open short has no valid stop intent. No flatten was sent.",
          alert: "NO VALID STOP INTENT FOR THIS SHORT. No flatten was sent.",
          walletAvailableInr: availableInr,
          marginMode,
          position: state.position,
          positionSize: state.position.size,
          positionSymbol: state.position.symbol,
        });
      }
      return closeReport(
        state.position,
        "Open short had no stop to restore and was confirmed flat.",
        "Open short has no stop and the cover did not flatten it.",
      );
    }
    const outcome = await ensureStop(state.position, restore);
    return finishProtection(state.position, outcome, "stop-restored");
  }

  if (state.action === "protected" || state.action === "skip-duplicate") {
    return report({
      status: state.action,
      walletAvailableInr: availableInr,
      marginMode,
      position: state.action === "protected" ? state.position : null,
    });
  }

  if (!intent.entriesAllowed) return report({ status: "entries-blocked", walletAvailableInr: availableInr, marginMode });
  if (!intent.riskApproved || !intent.symbol || intent.productId == null || intent.entryUsd == null || intent.stopUsd == null) {
    return report({
      status: "risk-rejected",
      error: "Risk engine did not approve an entry. No order was sent.",
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  const productId = intent.productId;

  const ready = accountReadyForNewEntry({ marginMode, positions, orders });
  if (!ready.ok) {
    return report({
      status: "blocked",
      error: marginMode == null && marginError ? marginError : ready.error,
      walletAvailableInr: availableInr,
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
  if (!product.ok) return report({ status: "blocked", error: product.error, walletAvailableInr: availableInr, marginMode });

  if (!loss.measured) {
    return report({
      status: "blocked",
      error: loss.reason,
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (loss.breached) {
    return report({
      status: "daily-loss",
      error: `Trial loss ${loss.lossInr.toFixed(2)} INR has reached the configured ${loss.limitInr.toFixed(2)} INR limit. No new entry.`,
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (
    intent.consecutiveLosingCloses == null ||
    !Number.isFinite(intent.consecutiveLosingCloses) ||
    intent.consecutiveLosingCloses < 0
  ) {
    return report({
      status: "blocked",
      error: "Consecutive losses are unavailable. No new entry.",
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (!policy) {
    return report({
      status: "blocked",
      error: "Risk policy is not configured. No new entry.",
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (intent.consecutiveLosingCloses >= policy.maxConsecutiveLosses) {
    return report({
      status: "blocked",
      error: `Consecutive losses ${intent.consecutiveLosingCloses} reached the configured limit ${policy.maxConsecutiveLosses}. No new entry. The position was not flattened for the streak.`,
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (positions.filter((position) => position.size !== 0).length >= policy.maxLivePositions) {
    return report({
      status: "blocked",
      error: "Configured live position limit is already in use. No new entry.",
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  if (availableInr == null) {
    return report({
      status: "blocked",
      error: walletError ?? "Wallet unavailable. No new entry.",
      walletAvailableInr: null,
      marginMode,
    });
  }

  const rates = feeAndFundingUsable(intent.feeRate, intent.fundingRate);
  if (!rates.ok) {
    return report({ status: "blocked", error: rates.reason, walletAvailableInr: availableInr, marginMode });
  }
  const leverage = liveLeverage({
    configuredCap: intent.configuredLeverageCap,
    exchangeCap: intent.exchangeLeverageCap,
    ceiling: policy.leverageCap,
  });
  if (leverage == null) {
    return report({
      status: "blocked",
      error: "Live leverage is not inside the configured ceiling. No order was sent.",
      walletAvailableInr: availableInr,
      marginMode,
    });
  }
  const sized = sizeIsolatedShort({
    availableInr: availableInr,
    armedAvailableInr: intent.armedAvailableInr,
    leverage,
    entryUsd: intent.entryUsd,
    stopUsd: intent.stopUsd,
    contractValue: intent.contractValue ?? 0,
    feeRate: intent.feeRate,
    fundingRate: intent.fundingRate,
    minQty: intent.minQty,
    maxQty: intent.maxQty,
    riskApprovedQty: intent.riskApprovedQty,
    remainingTrialInr: loss.limitInr - loss.lossInr,
    limits: sizingLimits(policy),
  });
  if ("error" in sized) {
    return report({ status: "blocked", error: sized.error, walletAvailableInr: availableInr, marginMode });
  }

  const existing = await call({ method: "GET", path: `/v2/orders/client_order_id/${entryId}` });
  if (existing && typeof existing === "object" && (existing as { id?: unknown }).id != null) {
    return report({
      status: "skip-duplicate",
      walletAvailableInr: availableInr,
      marginMode,
      marginInr: sized.marginInr,
      plannedLossInr: sized.plannedLossInr,
      leverage: sized.leverage,
    });
  }

  const leveragePath = `/v2/products/${intent.productId}/orders/leverage`;
  let currentLeverage: number | null = null;
  try {
    currentLeverage = readLeverage(await call({ method: "GET", path: leveragePath }));
    if (currentLeverage == null || currentLeverage < 1) {
      return report({
        status: "blocked",
        error: "Exchange leverage could not be read. No entry order was sent.",
        walletAvailableInr: availableInr,
        marginMode,
      });
    }
    if (currentLeverage !== sized.leverage) {
      await call({
        method: "POST",
        path: leveragePath,
        body: { leverage: String(sized.leverage) },
      });
    }
    // Never trust the write acknowledgement: verify the effective setting with a fresh exchange read.
    const verifiedLeverage = readLeverage(await call({ method: "GET", path: leveragePath }));
    if (verifiedLeverage !== sized.leverage) {
      return report({
        status: "blocked",
        error: `Exchange leverage verification failed: requested ${sized.leverage}x, exchange reports ${verifiedLeverage == null ? "unavailable" : `${verifiedLeverage}x`}. No entry order was sent.`,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: verifiedLeverage,
      });
    }
    currentLeverage = verifiedLeverage;
  } catch {
    return report({
      status: "blocked",
      error: "Could not set and verify the exchange leverage. No entry order was sent.",
      walletAvailableInr: availableInr,
      marginMode,
      leverage: currentLeverage,
    });
  }

  let killedNow = false;
  if (intent.killLatched) {
    try {
      killedNow = await intent.killLatched();
    } catch {
      return report({
        status: "unconfirmed",
        error: "Kill state could not be re-read. No entry was sent.",
        alert: "CRITICAL: kill state is unknown. No entry was sent. Manual intervention required.",
        positionConfirmed: false,
        positionSize: null,
        positionSymbol: intent.symbol,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: sized.leverage,
      });
    }
  }
  if (killedNow) {
    const exposure = await readExposure(productId);
    if (exposure === "unknown") {
      return report({
        status: "unconfirmed",
        error: "Kill latched before entry. Exposure could not be re-read. No entry was sent.",
        alert: "CRITICAL: kill latched. Entry was not sent. Position is unconfirmed. Manual intervention required.",
        positionConfirmed: false,
        positionSize: null,
        positionSymbol: intent.symbol,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: sized.leverage,
      });
    }
    if (exposure === "flat") {
      return report({
        status: "killed",
        error: "Kill latched before entry. No entry was sent. Exchange exposure was flat.",
        positionConfirmed: true,
        positionSize: 0,
        positionSymbol: intent.symbol,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: sized.leverage,
      });
    }
    const lived: ExchangePosition = {
      productId,
      symbol: intent.symbol,
      size: exposure.size,
      marginMode: marginMode ?? "",
      entryPrice: exposure.entry ?? intent.entryUsd,
      markPrice: exposure.mark,
      contractValue: intent.contractValue,
      realizedPnl: null,
      unrealizedPnl: null,
      realizedFunding: null,
      quotingAsset: null,
      settlingAsset: null,
    };
    if (exposure.size > 0) {
      return report({
        status: "unprotected",
        error: "Kill latched before entry. Exchange shows a long. No order was sent.",
        alert: `UNPROTECTED: kill latched. Remaining size ${exposure.size}. CRITICAL: human intervention required.`,
        position: lived,
        positionSize: exposure.size,
        positionSymbol: intent.symbol,
        positionConfirmed: true,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: sized.leverage,
      });
    }
    return closeReport(
      lived,
      "Kill latched before entry. A short was already visible and was then confirmed flat.",
      "Kill latched before entry. A short was already visible and is still open.",
    );
  }

  const sellLimit = intent.entryUsd * (1 - intent.slippageBps / 10_000);
  if (!(await allowPost("entry", entryId ?? "missing", intent.productId, intent.symbol, 0))) {
    return report({
      status: "unconfirmed",
      error: "Entry was not sent. Management authority or an unresolved request blocked it.",
      alert: "CRITICAL: entry was not sent. Manual intervention required.",
      positionConfirmed: false,
      positionSize: null,
      positionSymbol: intent.symbol,
      walletAvailableInr: availableInr,
      marginMode,
      leverage: sized.leverage,
    });
  }
  let entryBody: unknown = null;
  let entryThrew = false;
  try {
    entryBody = await call({
      method: "POST",
      path: "/v2/orders",
      body: entryOrder({
        productId: intent.productId,
        qty: sized.qty,
        limitPrice: priceString(sellLimit, intent.tickSize),
        clientOrderId: entryId ?? "missing",
      }),
    });
  } catch {
    entryThrew = true;
  }
  const acknowledged = entryThrew ? "unknown" : filledQty(entryBody);
  const exposure = await readExposure(productId);
  if (exposure === "unknown") {
    return report({
      status: "unprotected",
      error: "Entry acknowledgement was incomplete and the position could not be re-read. No stop and no second entry were sent.",
      alert: "CRITICAL: entry outcome is unknown. Human intervention required. No duplicate order was sent.",
      positionConfirmed: false,
      positionSymbol: intent.symbol,
      positionSize: null,
      walletAvailableInr: availableInr,
      marginMode,
      leverage: sized.leverage,
    });
  }
  if (exposure === "flat") {
    if (acknowledged !== "unknown" && acknowledged >= 1) {
      return report({
        status: "unconfirmed",
        error: "Entry acknowledgement reported a fill but the position read was flat. No stop was sent.",
        alert: "CRITICAL: entry fill and position read disagree. Manual intervention required. No second entry was sent.",
        positionConfirmed: false,
        positionSize: null,
        positionSymbol: intent.symbol,
        walletAvailableInr: availableInr,
        marginMode,
        leverage: sized.leverage,
      });
    }
    return report({
      status: "unfilled",
      walletAvailableInr: availableInr,
      marginMode,
      marginInr: sized.marginInr,
      notionalInr: sized.notionalInr,
      plannedLossInr: sized.plannedLossInr,
      leverage: sized.leverage,
      feesInr: sized.feesInr,
      fundingInr: sized.fundingInr,
    });
  }
  if (exposure.size > 0) {
    return report({
      status: "unprotected",
      error: "Entry was followed by a long position. No protective buy was sent.",
      alert: `UNPROTECTED: exchange size is ${exposure.size}. CRITICAL: human intervention required.`,
      positionConfirmed: true,
      positionSize: exposure.size,
      positionSymbol: intent.symbol,
      walletAvailableInr: availableInr,
      marginMode,
      leverage: sized.leverage,
    });
  }
  const got = Math.abs(exposure.size);

  const filled: ExchangePosition = {
    productId,
    symbol: intent.symbol,
    size: -got,
    marginMode: "isolated",
    entryPrice: exposure.entry ?? intent.entryUsd,
    markPrice: exposure.mark,
    contractValue: intent.contractValue,
    realizedPnl: null,
    unrealizedPnl: null,
    realizedFunding: null,
    quotingAsset: intent.quotingAsset || null,
    settlingAsset: intent.settlingAsset || null,
  };
  const outcome = await ensureStop(filled, intent.stopUsd);
  const protectedReport = await finishProtection(filled, outcome, "protected", {
    marginInr: sized.marginInr,
    notionalInr: sized.notionalInr,
    plannedLossInr: sized.plannedLossInr,
    leverage: sized.leverage,
    feesInr: sized.feesInr,
    fundingInr: sized.fundingInr,
  });
  if (protectedReport.status !== "protected") return protectedReport;

  const targetStillAllowed = async (): Promise<boolean> => {
    if (intent.killLatched) {
      try {
        if (await intent.killLatched()) return false;
      } catch {
        return false;
      }
    }
    if (intent.holdLease) {
      try {
        if (!(await intent.holdLease())) return false;
      } catch {
        return false;
      }
    }
    return true;
  };

  // The stop above already holds the inflight slot, so this cannot call
  // gateLivePost. It still re-reads kill and renews the worker lease. The
  // target is reduce-only. Its response is ignored: a timeout, a rejection,
  // or a fill-shaped body is not a flat book and does not remove the stop.
  if (intent.takeProfitUsd != null && intent.takeProfitUsd < intent.entryUsd && (await targetStillAllowed())) {
    const targetId = clientOrderId(intent.trialId, intent.symbol ?? "", intent.cycleBucket, "tp");
    let existing: unknown = null;
    try {
      existing = await call({ method: "GET", path: `/v2/orders/client_order_id/${targetId}` });
    } catch {
      return protectedReport;
    }
    if (existing && typeof existing === "object" && (existing as { id?: unknown }).id != null) return protectedReport;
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
          clientOrderId: targetId,
        }),
      });
    } catch {
      // Not an exit. The covering stop from this cycle still stands.
    }
  }

  return protectedReport;
}
