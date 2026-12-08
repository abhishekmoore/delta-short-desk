import { createHmac } from "node:crypto";

export type DeltaOrderSide = "buy" | "sell";
export type DeltaOrderType = "market_order" | "limit_order";

export type DeltaOrderRequest = {
  product_id: number;
  size: number;
  side: DeltaOrderSide;
  order_type: DeltaOrderType;
  limit_price?: string;
  client_order_id?: string;
  reduce_only?: boolean;
  stop_order_type?: "stop_loss_order" | "take_profit_order";
  stop_price?: string;
  stop_trigger_method?: "mark_price" | "last_traded_price" | "spot_price";
};

export type DeltaClientOptions = {
  apiKey: string;
  apiSecret: string;
  /** Must be the official India production API origin. */
  baseUrl?: string;
  /** Order mutations are denied unless this is explicitly true. */
  allowOrderWrites?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

export class DeltaApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = "DeltaApiError";
  }
}

function assertOrder(order: DeltaOrderRequest): void {
  if (!Number.isSafeInteger(order.product_id) || order.product_id <= 0) {
    throw new Error("Delta order requires a positive product_id.");
  }
  if (!Number.isSafeInteger(order.size) || order.size <= 0) {
    throw new Error("Delta order size must be a positive integer.");
  }
  if (order.order_type === "limit_order" && !(Number(order.limit_price) > 0)) {
    throw new Error("Limit orders require a positive limit_price.");
  }
  if (order.stop_order_type && !(Number(order.stop_price) > 0)) {
    throw new Error("Conditional orders require a positive stop_price.");
  }
  if (order.stop_order_type && order.reduce_only !== true) {
    throw new Error("Protective stop/target orders must be reduce_only.");
  }
}

export function deltaSignature(
  secret: string,
  method: string,
  timestamp: string,
  requestPath: string,
  queryString = "",
  body = "",
): string {
  const prehash = method.toUpperCase() + timestamp + requestPath + queryString + body;
  return createHmac("sha256", secret).update(prehash, "utf8").digest("hex");
}

/**
 * Minimal authenticated Delta India REST client.
 *
 * It deliberately has no retry logic: a timed-out order mutation has an
 * unknown outcome and must be reconciled against the exchange before retrying.
 * Order writes are disabled unless allowOrderWrites is explicitly enabled.
 */
export class DeltaIndiaClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly allowOrderWrites: boolean;

  constructor(private readonly options: DeltaClientOptions) {
    if (!options.apiKey.trim() || !options.apiSecret.trim()) {
      throw new Error("Delta API credentials are required.");
    }
    this.baseUrl = (options.baseUrl ?? "https://api.india.delta.exchange").replace(/\/$/, "");
    const parsed = new URL(this.baseUrl);
    if (parsed.protocol !== "https:" || parsed.origin !== "https://api.india.delta.exchange") {
      throw new Error("Only the official Delta India production API origin is allowed.");
    }
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.allowOrderWrites = options.allowOrderWrites === true;
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    queryString = "",
    payload?: unknown,
    mutation = false,
  ): Promise<T> {
    if (!path.startsWith("/v2/") || path.includes("#")) {
      throw new Error("Delta API path must be a fragment-free /v2 path.");
    }
    if (mutation && !this.allowOrderWrites) {
      throw new Error("Delta order writes are disabled. Reconciliation is required before enabling them.");
    }
    const body = payload === undefined ? "" : JSON.stringify(payload);
    const timestamp = String(Math.floor(this.now() / 1000));
    const signature = deltaSignature(
      this.options.apiSecret,
      method,
      timestamp,
      path,
      queryString,
      body,
    );
    const response = await this.fetchImpl(this.baseUrl + path + queryString, {
      method,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": "shortline-delta-client/1.0",
        "api-key": this.options.apiKey,
        timestamp,
        signature,
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      throw new DeltaApiError("Delta returned a non-JSON response.", response.status);
    }
    if (!response.ok) {
      const error = data && typeof data === "object" ? (data as Record<string, unknown>).error : null;
      const code = error && typeof error === "object" ? String((error as Record<string, unknown>).code ?? "") : undefined;
      throw new DeltaApiError(
        "Delta API request failed" + (code ? ": " + code : "."),
        response.status,
        code,
      );
    }
    if (!data || typeof data !== "object" || (data as Record<string, unknown>).success === false) {
      throw new DeltaApiError("Delta API returned an unsuccessful response.", response.status);
    }
    return data as T;
  }

  getWalletBalances<T = unknown>(): Promise<T> {
    return this.request<T>("GET", "/v2/wallet/balances");
  }

  getPositions<T = unknown>(): Promise<T> {
    return this.request<T>("GET", "/v2/positions/margined");
  }

  getOpenOrders<T = unknown>(): Promise<T> {
    return this.request<T>("GET", "/v2/orders", "?state=open");
  }

  getOrderHistory<T = unknown>(): Promise<T> {
    return this.request<T>("GET", "/v2/orders/history");
  }

  getOrderLeverage<T = unknown>(productId: number): Promise<T> {
    if (!Number.isSafeInteger(productId) || productId <= 0) {
      throw new Error("A positive product id is required.");
    }
    return this.request<T>("GET", `/v2/products/${productId}/orders/leverage`);
  }

  placeOrder<T = unknown>(order: DeltaOrderRequest): Promise<T> {
    assertOrder(order);
    return this.request<T>("POST", "/v2/orders", "", order, true);
  }

  cancelOrder<T = unknown>(id: string | number): Promise<T> {
    if (!(typeof id === "string" && id.trim()) && !(typeof id === "number" && Number.isSafeInteger(id) && id > 0)) {
      throw new Error("A valid Delta order id is required.");
    }
    return this.request<T>("DELETE", `/v2/orders/${encodeURIComponent(String(id))}`, "", undefined, true);
  }
}
