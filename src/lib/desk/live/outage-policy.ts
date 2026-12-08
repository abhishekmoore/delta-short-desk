import { parseStrictOrder } from "./reconcile.ts";
import {
  ENTRY_OUTCOME_UNKNOWN,
  FLATTEN_OUTCOME_UNKNOWN,
  KILL_BOOK_UNREADABLE,
  KILL_ENTRY_UNKNOWN,
  KILL_FLATTEN_UNKNOWN,
  STOP_OUTCOME_UNKNOWN,
  stopIntentBinds,
  type InflightRole,
  type ManagementToken,
} from "./token.ts";

export type LookupState = "found-terminal" | "found-open" | "not-found" | "unavailable";

export type PositionView =
  | { kind: "unknown" }
  | { kind: "flat" }
  | { kind: "long"; productId: number; symbol: string }
  | { kind: "multi" }
  | { kind: "short"; productId: number; symbol: string; size: number; isolated: boolean };

export type OrderView = "unknown" | "readable";

export type ManagementDecision = {
  post: "none" | "stop" | "flatten";
  /** Always false. A token never authorizes an entry. */
  entryAuthorized: false;
  clearInflight: boolean;
  bindShort: boolean;
  phrase: string | null;
  manual: boolean;
};

/**
 * Client-order lookup. Null, `{ result: null }` (the HTTP client's 404 mapping),
 * a missing result, success:false, a malformed order, or a mismatched id,
 * product, or role is UNAVAILABLE. Those do not clear inflight.
 *
 * NOT_FOUND is only the explicit empty document:
 * `{ success: true, result: { empty: true }, error: { code: "not_found" } }`
 * with no order id and no product id. The live HTTP client does not emit that
 * shape. A transport 404 stays unavailable on purpose.
 */
export function classifyClientLookup(
  body: unknown,
  expected: { clientOrderId: string; productId: number; role: InflightRole },
): LookupState {
  if (body == null || typeof body !== "object" || Array.isArray(body)) return "unavailable";
  const record = body as Record<string, unknown>;
  if (record.success !== true) return "unavailable";
  if (!("result" in record)) return "unavailable";
  if (isExplicitNotFound(record)) return "not-found";
  if (record.result == null || typeof record.result !== "object" || Array.isArray(record.result)) return "unavailable";
  const order = parseStrictOrder(record.result);
  if (!order || order.clientOrderId !== expected.clientOrderId || order.productId !== expected.productId) return "unavailable";
  if (!roleMatches(order, expected.role)) return "unavailable";
  const state = order.state.toLowerCase();
  if (state === "closed" || state === "cancelled" || state === "canceled" || state === "rejected" || state === "filled") {
    return "found-terminal";
  }
  if (state === "open" || state === "pending") return "found-open";
  return "unavailable";
}

function isExplicitNotFound(record: Record<string, unknown>): boolean {
  const error = record.error;
  if (!error || typeof error !== "object" || Array.isArray(error)) return false;
  if ((error as { code?: unknown }).code !== "not_found") return false;
  const result = record.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const row = result as Record<string, unknown>;
  return row.empty === true && !("id" in row) && !("client_order_id" in row) && !("product_id" in row);
}

function roleMatches(order: { side: string; reduceOnly: boolean; stopOrderType: string | null }, role: InflightRole): boolean {
  if (role === "entry") return order.side === "sell" && !order.reduceOnly && order.stopOrderType == null;
  if (role === "stop") return order.side === "buy" && order.reduceOnly && order.stopOrderType === "stop_loss_order";
  return order.side === "buy" && order.reduceOnly && order.stopOrderType == null;
}

function none(partial: Partial<ManagementDecision> = {}): ManagementDecision {
  return {
    post: "none",
    entryAuthorized: false,
    clearInflight: false,
    bindShort: false,
    phrase: null,
    manual: false,
    ...partial,
  };
}

function ordersAreReadable(orders: OrderView, covering: boolean | null): boolean {
  return orders === "readable" && covering != null;
}

/**
 * Pure outage and inflight decision. `covering` is meaningful only when orders are readable.
 * A NOT_FOUND entry lookup never clears inflight and never allows a stop or flatten.
 */
export function decideManagement(input: {
  token: ManagementToken | null;
  lockOk: boolean;
  integrityOk: boolean;
  readOnlyCycle: boolean;
  position: PositionView;
  orders: OrderView;
  covering: boolean | null;
  lookup: LookupState | null;
  now: number;
}): ManagementDecision {
  if (!input.lockOk || !input.integrityOk || !input.token || input.token.releasedAt != null) {
    const exposed = input.position.kind === "short" || input.position.kind === "long" || input.position.kind === "unknown";
    return none({
      manual: !input.integrityOk || exposed,
      phrase: !input.integrityOk ? "LOCK INTEGRITY FAILED. Management authority revoked. No order was sent." : null,
    });
  }
  const token = input.token;
  const killed = token.killedAt != null;
  if (input.readOnlyCycle) {
    return none({ phrase: "READ ONLY AFTER OWNERSHIP CHANGE. No order was sent.", manual: input.position.kind === "short" });
  }
  const inflight = token.inflight;
  if (inflight) {
    return decideInflight(input, killed);
  }
  if (input.position.kind === "unknown") {
    return none({
      manual: token.confirmedShortSize != null,
      phrase: token.confirmedShortSize != null ? "EXCHANGE POSITION UNKNOWN. Not treated as flat." : null,
    });
  }
  if (input.position.kind === "long" || input.position.kind === "multi") {
    return none({ manual: true, phrase: "EXCHANGE EXPOSURE IS NOT A SINGLE SHORT. No order was sent." });
  }
  if (input.position.kind === "flat") {
    return none();
  }
  const position = input.position;
  if (!position.isolated) {
    return none({ manual: true, phrase: "OPEN SHORT IS NOT ISOLATED. No order was sent." });
  }
  if (token.productId != null && token.flatAt == null && token.confirmedShortSize != null && (token.productId !== position.productId || token.productSymbol !== position.symbol)) {
    return none({ manual: true, phrase: "EXCHANGE PRODUCT DOES NOT MATCH THE MANAGEMENT TOKEN. No order was sent." });
  }
  if (token.productId == null || token.flatAt != null || token.confirmedShortSize == null || token.confirmedAt == null) {
    return none({ bindShort: true, manual: true, phrase: "SHORT CONFIRMED. Waiting for the next cycle before any order." });
  }
  if (killed) {
    if (!ordersAreReadable(input.orders, input.covering)) {
      return none({ phrase: KILL_BOOK_UNREADABLE, manual: true });
    }
    return none({ post: "flatten", manual: true });
  }
  if (input.orders !== "readable" || input.covering == null) {
    return none({ manual: true, phrase: "ORDER BOOK UNKNOWN. No stop or close was sent." });
  }
  if (input.covering) return none();
  const intent = token.stopIntent;
  if (!intent || !stopIntentBinds(token, intent, position, input.now)) {
    return none({ manual: true, phrase: "NO VALID STOP INTENT FOR THIS SHORT. No flatten was sent." });
  }
  return none({ post: "stop" });
}

function decideInflight(
  input: { token: ManagementToken | null; position: PositionView; orders: OrderView; covering: boolean | null; lookup: LookupState | null },
  killed: boolean,
): ManagementDecision {
  const inflight = input.token?.inflight;
  if (!inflight) return none();
  const lookup = input.lookup ?? "unavailable";
  if (inflight.role === "entry") {
    const agrees =
      lookup === "found-terminal" &&
      ((input.position.kind === "short" && input.position.productId === inflight.productId) || input.position.kind === "flat");
    if (agrees && input.orders === "readable") {
      return none({ clearInflight: true, phrase: "ENTRY OUTCOME CONFIRMED. No stop or entry on this cycle." });
    }
    return none({
      manual: true,
      phrase: killed ? KILL_ENTRY_UNKNOWN : ENTRY_OUTCOME_UNKNOWN,
    });
  }
  if (inflight.role === "stop") {
    if (input.orders === "readable" && input.covering === true) {
      return none({ clearInflight: true, phrase: "COVERING STOP IS VISIBLE. No second stop was sent." });
    }
    return none({ manual: true, phrase: STOP_OUTCOME_UNKNOWN });
  }
  if (input.position.kind === "flat" && input.orders === "readable") {
    return none({ clearInflight: true, phrase: "POSITION READ IS FLAT. No further close was sent." });
  }
  if (lookup === "found-open") {
    return none({ manual: true, phrase: "FLATTEN ORDER IS STILL OPEN. No second close was sent." });
  }
  return none({
    manual: true,
    phrase: killed ? KILL_FLATTEN_UNKNOWN : FLATTEN_OUTCOME_UNKNOWN,
  });
}
