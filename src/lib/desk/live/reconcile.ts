export type ExchangePosition = {
  productId: number;
  symbol: string;
  size: number;
  marginMode: string;
  entryPrice: number | null;
  markPrice: number | null;
  contractValue: number | null;
  /** Null when the exchange omitted the field or it was not a finite number. Never coerced to zero. */
  realizedPnl: number | null;
  unrealizedPnl: number | null;
  realizedFunding: number | null;
  quotingAsset: string | null;
  settlingAsset: string | null;
};

export type RestingOrder = {
  id: number | null;
  clientOrderId: string | null;
  productId: number;
  stopOrderType: string | null;
  stopPrice: number | null;
  stopTriggerMethod: string | null;
  orderType: string | null;
  limitPrice: number | null;
  reduceOnly: boolean;
  side: string;
  size: number;
  state: string;
};

export type ReconcileAction =
  | { action: "flat" }
  | { action: "skip-duplicate"; clientOrderId: string }
  | { action: "halt-position"; reason: string }
  | { action: "needs-stop"; position: ExchangePosition }
  | { action: "protected"; position: ExchangePosition };

export function parsePosition(row: unknown): ExchangePosition | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  const size = Number(item.size);
  if (!Number.isFinite(size) || size === 0) return null;
  const productId = Number(item.product_id);
  const symbol = String(item.product_symbol ?? "");
  if (!Number.isFinite(productId) || !symbol) return null;
  return {
    productId,
    symbol,
    size,
    marginMode: String(item.margin_mode ?? ""),
    entryPrice: Number.isFinite(Number(item.entry_price)) ? Number(item.entry_price) : null,
    markPrice: Number.isFinite(Number(item.mark_price)) ? Number(item.mark_price) : null,
    contractValue: contractValueOf(item),
    realizedPnl: unlabeledNumber(item.realized_pnl),
    unrealizedPnl: unlabeledNumber(item.unrealized_pnl),
    realizedFunding: unlabeledNumber(item.realized_funding),
    quotingAsset: nestedAsset(item, "quoting_asset"),
    settlingAsset: nestedAsset(item, "settling_asset"),
  };
}

const NOT_FLAT = "The book was not treated as flat.";

/**
 * Margined position payload. An empty list is flat. Anything else that is not
 * a list of readable rows is unknown, including an object, a missing result,
 * success:false, and a mix of valid and invalid rows. Unknown is not flat.
 */
export function readMarginedBook(
  body: unknown,
): { ok: true; positions: ExchangePosition[]; sizes: number[] } | { ok: false; reason: string } {
  const rows = marginedRows(body);
  if (!rows.ok) return { ok: false, reason: `${rows.reason} ${NOT_FLAT}` };
  const positions: ExchangePosition[] = [];
  const sizes: number[] = [];
  for (const row of rows.rows) {
    const known = knownPositionRow(row);
    if (!known.ok) {
      return { ok: false, reason: `A position row could not be parsed. ${NOT_FLAT}` };
    }
    sizes.push(known.size);
    if (known.position) positions.push(known.position);
  }
  return { ok: true, positions, sizes };
}

function marginedRows(body: unknown): { ok: true; rows: unknown[] } | { ok: false; reason: string } {
  if (Array.isArray(body)) return { ok: true, rows: body };
  if (!body || typeof body !== "object") return { ok: false, reason: "Position response was not a list." };
  const record = body as Record<string, unknown>;
  if (record.success === false) return { ok: false, reason: "Position read was rejected." };
  if (!("result" in record)) return { ok: false, reason: "Position response has no result." };
  if (!Array.isArray(record.result)) return { ok: false, reason: "Position result was not a list." };
  return { ok: true, rows: record.result };
}

/** Size 0 is a real flat row. A missing size, id, or symbol is not a position and is not dropped. */
function knownPositionRow(
  row: unknown,
): { ok: true; size: number; position: ExchangePosition | null } | { ok: false } {
  if (!row || typeof row !== "object" || Array.isArray(row)) return { ok: false };
  const item = row as Record<string, unknown>;
  const size = Number(item.size);
  const productId = Number(item.product_id);
  const symbol = String(item.product_symbol ?? "");
  if (!Number.isFinite(size) || !Number.isFinite(productId) || symbol.length === 0) return { ok: false };
  if (size === 0) return { ok: true, size: 0, position: null };
  const position = parsePosition(row);
  if (!position) return { ok: false };
  return { ok: true, size: position.size, position };
}

function unlabeledNumber(value: unknown): number | null {
  if (value == null || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function nestedAsset(item: Record<string, unknown>, key: "quoting_asset" | "settling_asset"): string | null {
  const product = item.product;
  const source = product && typeof product === "object" ? (product as Record<string, unknown>)[key] : item[key];
  if (!source || typeof source !== "object") return null;
  const symbol = (source as { symbol?: unknown }).symbol;
  if (typeof symbol !== "string" || symbol.trim() === "") return null;
  return symbol.trim().toUpperCase();
}

function contractValueOf(item: Record<string, unknown>): number | null {
  const direct = Number(item.contract_value);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const product = item.product;
  if (product && typeof product === "object") {
    const nested = Number((product as { contract_value?: unknown }).contract_value);
    if (Number.isFinite(nested) && nested > 0) return nested;
  }
  return null;
}

export function parseOrder(row: unknown): RestingOrder | null {
  if (!row || typeof row !== "object") return null;
  const item = row as Record<string, unknown>;
  const productId = Number(item.product_id);
  if (!Number.isFinite(productId)) return null;
  return {
    id: Number.isFinite(Number(item.id)) ? Number(item.id) : null,
    clientOrderId: item.client_order_id == null ? null : String(item.client_order_id),
    productId,
    stopOrderType: item.stop_order_type == null ? null : String(item.stop_order_type),
    stopPrice: Number.isFinite(Number(item.stop_price)) && Number(item.stop_price) > 0 ? Number(item.stop_price) : null,
    stopTriggerMethod: item.stop_trigger_method == null ? null : String(item.stop_trigger_method),
    orderType: item.order_type == null ? null : String(item.order_type),
    limitPrice: Number.isFinite(Number(item.limit_price)) && Number(item.limit_price) > 0 ? Number(item.limit_price) : null,
    reduceOnly: String(item.reduce_only) === "true" || item.reduce_only === true,
    side: String(item.side ?? ""),
    size: Number(item.size ?? 0) || 0,
    state: String(item.state ?? ""),
  };
}

const ORDER_UNKNOWN = "The order book was not treated as empty.";

/**
 * Open-order payload. An empty list is a real empty book. One unreadable row,
 * a missing result, or a rejected read makes the whole book unknown. Rows are
 * not dropped. Unknown is not "no orders".
 */
export function readOrderBook(body: unknown): { ok: true; orders: RestingOrder[]; truncated: boolean } | { ok: false; reason: string } {
  const rows = listedOrderRows(body);
  if (!rows.ok) return { ok: false, reason: `${rows.reason} ${ORDER_UNKNOWN}` };
  if (rows.rows.length >= 100) {
    for (const row of rows.rows) {
      if (!strictOrder(row)) return { ok: false, reason: `An order row could not be parsed. ${ORDER_UNKNOWN}` };
    }
    return { ok: true, orders: [], truncated: true };
  }
  const orders: RestingOrder[] = [];
  for (const row of rows.rows) {
    const parsed = strictOrder(row);
    if (!parsed) return { ok: false, reason: `An order row could not be parsed. ${ORDER_UNKNOWN}` };
    orders.push(parsed);
  }
  return { ok: true, orders, truncated: false };
}

function listedOrderRows(body: unknown): { ok: true; rows: unknown[] } | { ok: false; reason: string } {
  if (Array.isArray(body)) return { ok: true, rows: body };
  if (!body || typeof body !== "object") return { ok: false, reason: "Order response was not a list." };
  const record = body as Record<string, unknown>;
  if (record.success === false) return { ok: false, reason: "Order read was rejected." };
  if (!("result" in record)) return { ok: false, reason: "Order response has no result." };
  if (!Array.isArray(record.result)) return { ok: false, reason: "Order result was not a list." };
  return { ok: true, rows: record.result };
}

export function parseStrictOrder(row: unknown): RestingOrder | null {
  return strictOrder(row);
}

/** Every field required to tell a stop or a reduce-only close from a normal order. Missing means unknown, not a default. */
function strictOrder(row: unknown): RestingOrder | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const item = row as Record<string, unknown>;
  const productId = Number(item.product_id);
  if (!Number.isFinite(productId)) return null;
  const side = typeof item.side === "string" ? item.side.toLowerCase() : "";
  if (side !== "buy" && side !== "sell") return null;
  if (typeof item.state !== "string" || item.state.length === 0) return null;
  if (!("size" in item)) return null;
  const size = Number(item.size);
  if (!Number.isFinite(size) || size < 0) return null;
  if (!("reduce_only" in item)) return null;
  const reduceRaw = item.reduce_only;
  const reduceOnly = reduceRaw === true || reduceRaw === "true" ? true : reduceRaw === false || reduceRaw === "false" ? false : null;
  if (reduceOnly == null) return null;
  if (!("stop_order_type" in item)) return null;
  const stopRaw = item.stop_order_type;
  if (stopRaw != null && typeof stopRaw !== "string") return null;
  const stopPrice = item.stop_price == null ? null : Number(item.stop_price);
  if (stopRaw === "stop_loss_order" && (!Number.isFinite(stopPrice) || !(stopPrice! > 0))) return null;
  if (stopRaw === "stop_loss_order" && item.stop_trigger_method !== "mark_price") return null;
  if (stopRaw === "stop_loss_order" && item.order_type !== "limit_order") return null;
  if (stopRaw === "stop_loss_order" && !(Number.isFinite(Number(item.limit_price)) && Number(item.limit_price) > 0)) return null;
  if (stopRaw !== "stop_loss_order" && stopPrice != null && (!Number.isFinite(stopPrice) || !(stopPrice > 0))) return null;
  const id = item.id == null ? null : Number(item.id);
  if (item.id != null && !Number.isFinite(id)) return null;
  const clientOrderId = item.client_order_id == null ? null : String(item.client_order_id);
  const identified = (id != null && Number.isFinite(id)) || (clientOrderId != null && clientOrderId.length > 0);
  if (!identified) return null;
  return {
    id: id != null && Number.isFinite(id) ? id : null,
    clientOrderId: clientOrderId != null && clientOrderId.length > 0 ? clientOrderId : null,
    productId,
    stopOrderType: stopRaw == null || stopRaw === "" ? null : stopRaw,
    stopPrice: Number.isFinite(stopPrice) && stopPrice! > 0 ? stopPrice : null,
    stopTriggerMethod: typeof item.stop_trigger_method === "string" ? item.stop_trigger_method : null,
    orderType: typeof item.order_type === "string" ? item.order_type : null,
    limitPrice: Number.isFinite(Number(item.limit_price)) && Number(item.limit_price) > 0 ? Number(item.limit_price) : null,
    reduceOnly,
    side,
    size,
    state: item.state,
  };
}

/** A stop counts only while Delta says it is pending (waiting) or open, and it covers the short. */
export function stopCoversPosition(
  order: RestingOrder,
  position: { productId: number; size: number },
  expected: { clientOrderId: string; stopPrice: number; limitPrice: number },
): boolean {
  const live = order.state === "pending" || order.state === "open";
  return (
    live &&
    order.productId === position.productId &&
    order.clientOrderId === expected.clientOrderId &&
    order.stopOrderType === "stop_loss_order" &&
    order.stopTriggerMethod === "mark_price" &&
    order.orderType === "limit_order" &&
    order.limitPrice != null &&
    Math.abs(order.limitPrice - expected.limitPrice) <= Math.max(1e-8, expected.limitPrice * 1e-8) &&
    order.stopPrice != null &&
    Math.abs(order.stopPrice - expected.stopPrice) <= Math.max(1e-8, expected.stopPrice * 1e-8) &&
    order.reduceOnly &&
    order.side === "buy" &&
    order.size + 1e-9 >= Math.abs(position.size)
  );
}

/**
 * Restart check. A short without a live reduce-only stop is not treated as protected.
 * GET /v2/positions requires a product id, so the caller passes the margined list.
 */
export function reconcile(input: {
  positions: ExchangePosition[];
  orders: RestingOrder[];
  entryClientId: string | null;
  expectedStop: { clientOrderId: string; stopPrice: number; limitPrice: number } | null;
}): ReconcileAction {
  const open = input.positions.filter((position) => position.size !== 0);
  if (open.length > 1) {
    return { action: "halt-position", reason: "More than one exchange position is open." };
  }
  if (open.length === 1) {
    const position = open[0];
    if (position.size > 0) {
      return { action: "halt-position", reason: "Exchange position is long. This desk only shorts." };
    }
    if (position.marginMode !== "isolated") {
      return { action: "halt-position", reason: "Open position is not isolated margin. Account margin mode is not changed." };
    }
    const covered = input.expectedStop != null &&
      input.orders.some((order) => stopCoversPosition(order, position, input.expectedStop!));
    return covered ? { action: "protected", position } : { action: "needs-stop", position };
  }
  if (input.entryClientId && input.orders.some((order) => order.clientOrderId === input.entryClientId)) {
    return { action: "skip-duplicate", clientOrderId: input.entryClientId };
  }
  return { action: "flat" };
}

/** PUT /v2/users/margin_mode changes the whole account. Never call it when the book is not already isolated and flat. */
export function accountReadyForNewEntry(input: {
  marginMode: string | null;
  positions: ExchangePosition[];
  orders: RestingOrder[];
}): { ok: true } | { ok: false; error: string } {
  if (input.positions.some((position) => position.size !== 0)) {
    return { ok: false, error: "An exchange position is already open. No new entry and no margin-mode change." };
  }
  if (input.orders.length > 0) {
    return { ok: false, error: "A resting order is already on the account. No new entry and no margin-mode change." };
  }
  if (input.marginMode == null) {
    return {
      ok: false,
      error: "Margin mode could not be read. PUT /v2/users/margin_mode is account-wide and was not called.",
    };
  }
  if (input.marginMode !== "isolated") {
    return {
      ok: false,
      error: `Account margin mode is ${input.marginMode}, not isolated. It was not changed.`,
    };
  }
  return { ok: true };
}
