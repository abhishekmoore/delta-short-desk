export type ExchangePosition = {
  productId: number;
  symbol: string;
  size: number;
  marginMode: string;
  entryPrice: number | null;
  markPrice: number | null;
  contractValue: number | null;
  /** Raw exchange fields. The schema does not state a unit, so the loss gate does not read these. */
  realizedPnl: number;
  unrealizedPnl: number;
  realizedFunding: number;
};

export type RestingOrder = {
  id: number | null;
  clientOrderId: string | null;
  productId: number;
  stopOrderType: string | null;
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
    realizedPnl: Number(item.realized_pnl ?? 0) || 0,
    unrealizedPnl: Number(item.unrealized_pnl ?? 0) || 0,
    realizedFunding: Number(item.realized_funding ?? 0) || 0,
  };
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
    reduceOnly: String(item.reduce_only) === "true" || item.reduce_only === true,
    side: String(item.side ?? ""),
    size: Number(item.size ?? 0) || 0,
    state: String(item.state ?? ""),
  };
}

/** A stop counts only while Delta says it is pending (waiting) or open, and it covers the short. */
export function stopCoversPosition(order: RestingOrder, position: { productId: number; size: number }): boolean {
  const live = order.state === "pending" || order.state === "open";
  return (
    live &&
    order.productId === position.productId &&
    order.stopOrderType === "stop_loss_order" &&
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
    const covered = input.orders.some((order) => stopCoversPosition(order, position));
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
