import {
  LoginRateLimiter,
  emailRate,
  evaluateAuthPost,
  globalRate,
  isEmailSignInPath,
  readAdminMode,
  recordLoginFailure,
  redactSensitiveText,
} from "./admin-policy";
import { auth } from "./server";

const limiter = new LoginRateLimiter();

async function submittedEmail(request: Request): Promise<string | null> {
  const type = request.headers.get("content-type") ?? "";
  if (!type.includes("json")) return null;
  try {
    const body = (await request.clone().json()) as { email?: unknown } | null;
    return body && typeof body.email === "string" ? body.email : null;
  } catch {
    return null;
  }
}

async function stripSessionToken(response: Response): Promise<Response> {
  const headers = new Headers();
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    headers.set(key, value);
  });
  for (const cookie of response.headers.getSetCookie()) headers.append("set-cookie", cookie);
  headers.delete("content-length");
  try {
    const body = (await response.json()) as { token?: unknown };
    if (body && typeof body === "object") delete body.token;
    return new Response(JSON.stringify(body), { status: response.status, headers });
  } catch {
    return new Response(null, { status: response.status, headers });
  }
}

/**
 * Better Auth HTTP entry. Registration is always refused. CSRF and the login
 * limiter apply only when private admin is configured, so the broker path is
 * unchanged while that env is unset.
 */
export async function handleAuthRequest(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const mode = readAdminMode(process.env);
  const enforce = mode.state === "on";
  const email = isEmailSignInPath(url.pathname) ? await submittedEmail(request) : null;
  const now = Date.now();
  const decision = evaluateAuthPost({
    method: request.method,
    pathname: url.pathname,
    origin: request.headers.get("origin"),
    host: request.headers.get("host"),
    secFetchSite: request.headers.get("sec-fetch-site"),
    secFetchMode: request.headers.get("sec-fetch-mode"),
    secFetchDest: request.headers.get("sec-fetch-dest"),
    trustedOrigins: mode.state === "on" ? mode.config.trustedOrigins : [],
    enforceCsrf: enforce,
    enforceLoginLimit: enforce,
    emailRate: enforce ? emailRate(limiter, email, now) : { allowed: true, retryAfterMs: 0 },
    globalRate: enforce ? globalRate(limiter, now) : { allowed: true, retryAfterMs: 0 },
  });
  if (decision.action === "deny") {
    const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
    if (decision.status === 429) {
      headers.set("retry-after", String(Math.max(1, Math.ceil(decision.retryAfterMs / 1000))));
    }
    return new Response(JSON.stringify({ message: decision.message }), { status: decision.status, headers });
  }
  try {
    const response = await auth.handler(request);
    if (
      enforce &&
      isEmailSignInPath(url.pathname) &&
      request.method.toUpperCase() === "POST" &&
      response.status !== 200
    ) {
      recordLoginFailure(limiter, email, Date.now());
    }
    if (
      response.ok &&
      isEmailSignInPath(url.pathname) &&
      request.method.toUpperCase() === "POST"
    ) {
      return stripSessionToken(response);
    }
    return response;
  } catch (error) {
    console.error(
      "[shortline] auth handler failed",
      redactSensitiveText(error instanceof Error ? error.message : "failed"),
    );
    return new Response(JSON.stringify({ message: "Sign-in failed" }), {
      status: 500,
      headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
}
