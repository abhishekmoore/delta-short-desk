import {
  ENTRY_OUTCOME_UNKNOWN,
  FLATTEN_OUTCOME_UNKNOWN,
  KILL_BOOK_UNREADABLE,
  KILL_ENTRY_UNKNOWN,
  KILL_FLATTEN_UNKNOWN,
  STOP_OUTCOME_UNKNOWN,
  stopIntentBinds,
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

export function classifyClientLookup(body: unknown, clientOrderId: string): LookupState {
  if (body == null) return "not-found";
  if (typeof body !== "object") return "unavailable";
  const record = body as Record<string, unknown>;
  const row = "result" in record ? record.result : body;
  if (record.success === false) return "unavailable";
  if (row == null) return "not-found";
  if (typeof row !== "object" || Array.isArray(row)) return "unavailable";
  const order = row as Record<string, unknown>;
  const id = order.client_order_id == null ? "" : String(order.client_order_id);
  if (id !== clientOrderId) return "unavailable";
  const state = typeof order.state === "string" ? order.state.toLowerCase() : "";
  if (state === "closed" || state === "cancelled" || state === "canceled" || state === "rejected" || state === "filled") {
    return "found-terminal";
  }
  if (state.length > 0) return "found-open";
  return "unavailable";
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
  if (token.productId != null && (token.productId !== position.productId || token.productSymbol !== position.symbol)) {
    return none({ manual: true, phrase: "EXCHANGE PRODUCT DOES NOT MATCH THE MANAGEMENT TOKEN. No order was sent." });
  }
  if (token.productId == null) {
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
