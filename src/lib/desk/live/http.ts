import { signaturePreimage, signDelta } from "./sign.ts";
import type { LiveCall, LiveExchange } from "./session.ts";

export function createDeltaExchange(input: {
  apiBase: string;
  apiKey: string;
  apiSecret: string;
  now?: () => number;
  fetchImpl?: typeof fetch;
}): LiveExchange {
  const fetchImpl = input.fetchImpl ?? fetch;
  const origin = input.apiBase.replace(/\/$/, "");
  return {
    async call(request: LiveCall) {
      const timestamp = String(Math.floor((input.now?.() ?? Date.now()) / 1000));
      const body = request.body == null ? "" : JSON.stringify(request.body);
      const preimage = signaturePreimage({
        method: request.method,
        timestamp,
        path: request.path,
        query: request.query,
        body,
      });
      const signature = signDelta(input.apiSecret, preimage);
      const query = request.query ? (request.query.startsWith("?") ? request.query : `?${request.query}`) : "";
      let response: Response;
      try {
        response = await fetchImpl(`${origin}${request.path}${query}`, {
          method: request.method,
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "api-key": input.apiKey,
            timestamp,
            signature,
            "user-agent": "shortline",
          },
          body: body || undefined,
          signal: AbortSignal.timeout(12_000),
        });
      } catch {
        throw new Error(`Delta request failed for ${request.method} ${request.path}.`);
      }
      if (
        response.status === 404 &&
        (request.path.includes("/orders/client_order_id/") ||
          request.path === "/v2/profile" ||
          request.path.endsWith("/orders/leverage"))
      ) {
        /* 404 is not proof the order is absent. Callers must treat this as unavailable. */
        return { result: null };
      }
      const text = await response.text();
      if (!response.ok) throw new Error(`Delta ${response.status} for ${request.method} ${request.path}.`);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(`Delta response was not JSON for ${request.path}.`);
      }
    },
  };
}
