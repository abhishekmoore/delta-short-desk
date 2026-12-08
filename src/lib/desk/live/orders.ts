import { createHash } from "node:crypto";

export type OrderBody = Record<string, string | number>;

/** One id per trial, symbol, and cycle. Restarts in the same cycle reuse it. Max 32 chars. */
export function clientOrderId(
  trialId: string,
  symbol: string,
  cycleBucket: number,
  role: "entry" | "stop" | "tp" | "flat",
  attempt = 0,
): string {
  const digest = createHash("sha256").update(`${trialId}|${symbol}|${cycleBucket}|${role}|${attempt}`).digest("hex");
  return (`sl${role.slice(0, 1)}${digest}`).slice(0, 32);
}

/** Stable for one short generation. Not a new id every minute. Not assumed to be idempotent at Delta. */
export function stableStopClientId(trialId: string, productId: number, generation: number): string {
  const digest = createHash("sha256").update(`${trialId}|${productId}|${generation}|stop`).digest("hex");
  return (`sls${digest}`).slice(0, 32);
}

export function entryOrder(input: {
  productId: number;
  qty: number;
  limitPrice: string;
  clientOrderId: string;
}): OrderBody {
  return {
    product_id: input.productId,
    size: input.qty,
    side: "sell",
    order_type: "limit_order",
    limit_price: input.limitPrice,
    time_in_force: "ioc",
    reduce_only: "false",
    client_order_id: input.clientOrderId,
  };
}

export function protectionOrder(input: {
  productId: number;
  qty: number;
  stopPrice: string;
  limitPrice: string;
  kind: "stop_loss_order" | "take_profit_order";
  clientOrderId: string;
}): OrderBody {
  return {
    product_id: input.productId,
    size: input.qty,
    side: "buy",
    order_type: "limit_order",
    limit_price: input.limitPrice,
    stop_order_type: input.kind,
    stop_price: input.stopPrice,
    stop_trigger_method: "mark_price",
    time_in_force: "gtc",
    reduce_only: "true",
    client_order_id: input.clientOrderId,
  };
}

export function flattenOrder(input: {
  productId: number;
  qty: number;
  limitPrice: string;
  clientOrderId: string;
}): OrderBody {
  return {
    product_id: input.productId,
    size: input.qty,
    side: "buy",
    order_type: "limit_order",
    limit_price: input.limitPrice,
    time_in_force: "ioc",
    reduce_only: "true",
    client_order_id: input.clientOrderId,
  };
}

export function orderIsStop(order: Record<string, unknown>): boolean {
  return order.stop_order_type === "stop_loss_order" && String(order.reduce_only) === "true" && order.side === "buy";
}
