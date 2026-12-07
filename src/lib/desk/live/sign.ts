import { createHmac } from "node:crypto";

/** Delta India signs `METHOD + timestamp + path + query + body`. Query includes the leading `?`. */
export function signaturePreimage(input: {
  method: string;
  timestamp: string;
  path: string;
  query?: string;
  body?: string;
}): string {
  const method = input.method.toUpperCase();
  const rawQuery = input.query ?? "";
  const query = rawQuery === "" ? "" : rawQuery.startsWith("?") ? rawQuery : `?${rawQuery}`;
  return `${method}${input.timestamp}${input.path}${query}${input.body ?? ""}`;
}

export function signDelta(secret: string, preimage: string): string {
  return createHmac("sha256", secret).update(preimage).digest("hex");
}

const SECRET_KEY = /api[-_]?key|secret|signature|password|token/i;

/** Drop credential-shaped fields before anything is stored or logged. */
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(item);
  }
  return out;
}
