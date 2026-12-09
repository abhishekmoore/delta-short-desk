/**
 * Private single-administrator policy. Pure: no database, no Better Auth
 * instance, no preview client, no Vite variables. Server code applies it.
 * When the admin env is unset, the desk stays on the existing dev path.
 */

export const MIN_ADMIN_PASSWORD_LENGTH = 12;
export const MIN_AUTH_SECRET_LENGTH = 32;
export const ADMIN_SESSION_SECONDS = 12 * 60 * 60;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_EMAIL_MAX = 5;
export const LOGIN_GLOBAL_MAX = 40;

export const ADMIN_COOKIE_ATTRIBUTES = {
  httpOnly: true,
  secure: true,
  sameSite: "lax" as const,
  path: "/",
};

export const ADMIN_COOKIE_NAMES = {
  sessionToken: "__Host-shortline.session_token",
  sessionData: "__Host-shortline.session_data",
  accountData: "__Host-shortline.account_data",
  dontRemember: "__Host-shortline.dont_remember",
} as const;

export const SENSITIVE_DESK_OPERATIONS = [
  "readDeskState",
  "runDeskCycle",
  "armLiveTrial",
  "killLiveTrial",
  "readLivePanel",
  "returnToPaper",
  "readLiveAccount",
  "clearDeskHalt",
] as const;

const PASSWORD_HASH = /^[0-9a-f]{32}:[0-9a-f]{128}$/i;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

export type EnabledAdmin = {
  email: string;
  password: string | null;
  passwordHash: string | null;
  secret: string;
  baseURL: string;
  trustedOrigins: string[];
};

export type AdminMode =
  | { state: "off" }
  | { state: "misconfigured"; problems: string[] }
  | { state: "on"; config: EnabledAdmin };

export type SessionClaim = { email: string; expiresAt: number };

export type DeskGate =
  | { kind: "desk"; adminRequired: boolean }
  | { kind: "login" }
  | { kind: "unavailable" };

const envValue = (env: Record<string, string | undefined>, key: string): string => {
  const value = env[key];
  return typeof value === "string" ? value : "";
};

const trimmed = (env: Record<string, string | undefined>, key: string): string =>
  envValue(env, key).trim();

export function parseHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (url.pathname !== "/" && url.pathname !== "") return null;
    if (url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Vite keys must not carry the admin password or the session secret. */
export function viteAuthLeak(env: Record<string, string | undefined>): string[] {
  const leaks: string[] = [];
  const secret = trimmed(env, "BETTER_AUTH_SECRET");
  const password = envValue(env, "SHORTLINE_ADMIN_PASSWORD");
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("VITE_") || !value) continue;
    if (/ADMIN_PASSWORD|BETTER_AUTH_SECRET|DELTA_API|SHORTLINE_ADMIN|GROK_AUTH/i.test(key)) {
      leaks.push(key);
      continue;
    }
    if (secret.length >= 8 && value.includes(secret)) leaks.push(key);
    else if (password.length >= 8 && value.includes(password)) leaks.push(key);
  }
  return leaks;
}

export function readAdminMode(env: Record<string, string | undefined>): AdminMode {
  const email = trimmed(env, "SHORTLINE_ADMIN_EMAIL").toLowerCase();
  const password = envValue(env, "SHORTLINE_ADMIN_PASSWORD");
  const passwordHash = trimmed(env, "SHORTLINE_ADMIN_PASSWORD_HASH");
  const secret = trimmed(env, "BETTER_AUTH_SECRET");
  const baseRaw = trimmed(env, "BETTER_AUTH_URL");
  const requireAdmin = trimmed(env, "SHORTLINE_REQUIRE_ADMIN") === "true";
  const requested = Boolean(email || password || passwordHash || requireAdmin);
  if (!requested) return { state: "off" };

  const problems: string[] = [];
  if (!EMAIL.test(email)) problems.push("Set SHORTLINE_ADMIN_EMAIL to one email address.");
  if (!password && !passwordHash) {
    problems.push("Set SHORTLINE_ADMIN_PASSWORD (at least 12 characters) or SHORTLINE_ADMIN_PASSWORD_HASH.");
  }
  if (password && password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    problems.push("SHORTLINE_ADMIN_PASSWORD must be at least 12 characters.");
  }
  if (!password && passwordHash && !PASSWORD_HASH.test(passwordHash)) {
    problems.push("SHORTLINE_ADMIN_PASSWORD_HASH must be a scrypt hash from npm run admin:hash.");
  }
  if (secret.length < MIN_AUTH_SECRET_LENGTH) {
    problems.push("Set BETTER_AUTH_SECRET to at least 32 characters.");
  }
  if (password && secret && password === secret) {
    problems.push("BETTER_AUTH_SECRET must not be the same as the admin password.");
  }
  const baseURL = baseRaw ? parseHttpOrigin(baseRaw) : null;
  if (!baseURL) problems.push("Set BETTER_AUTH_URL to the public http(s) origin, with no path.");
  if (requireAdmin && baseURL && !baseURL.startsWith("https://")) {
    problems.push("BETTER_AUTH_URL must be the public https:// origin when SHORTLINE_REQUIRE_ADMIN=true.");
  }
  const extra = trimmed(env, "SHORTLINE_TRUSTED_ORIGINS")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const trustedOrigins: string[] = [];
  if (baseURL) trustedOrigins.push(baseURL);
  for (const item of extra) {
    const origin = parseHttpOrigin(item);
    if (!origin) problems.push("SHORTLINE_TRUSTED_ORIGINS contains an invalid origin.");
    else if (!trustedOrigins.includes(origin)) trustedOrigins.push(origin);
  }
  const leaks = viteAuthLeak(env);
  if (leaks.length > 0) {
    problems.push("A VITE_ variable contains an authentication secret. Remove it and rebuild.");
  }
  if (problems.length > 0 || !baseURL) return { state: "misconfigured", problems };
  return {
    state: "on",
    config: {
      email,
      password: password || null,
      passwordHash: password ? null : passwordHash,
      secret,
      baseURL,
      trustedOrigins,
    },
  };
}

export function privateAdminAuthOptions(config: EnabledAdmin) {
  return {
    secret: config.secret,
    baseURL: config.baseURL,
    trustedOrigins: config.trustedOrigins,
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: MIN_ADMIN_PASSWORD_LENGTH,
      maxPasswordLength: 128,
    },
    session: {
      expiresIn: ADMIN_SESSION_SECONDS,
      updateAge: ADMIN_SESSION_SECONDS,
      disableSessionRefresh: true,
      cookieCache: { enabled: true, maxAge: 5 * 60 },
    },
    rateLimit: {
      enabled: true,
      window: LOGIN_WINDOW_MS / 1000,
      max: LOGIN_GLOBAL_MAX,
      customRules: {
        "/sign-in/email": { window: LOGIN_WINDOW_MS / 1000, max: LOGIN_EMAIL_MAX },
      },
    },
    advancedCookies: ADMIN_COOKIE_ATTRIBUTES,
    cookieNames: ADMIN_COOKIE_NAMES,
  };
}

export function planAdminDirectory(
  adminEmail: string,
  users: { id: string; email: string }[],
): { removeUserIds: string[] } {
  const want = adminEmail.toLowerCase();
  return {
    removeUserIds: users.filter((user) => user.email.toLowerCase() !== want).map((user) => user.id),
  };
}

export function sessionUsable(session: SessionClaim | null, adminEmail: string, now: number): boolean {
  if (!session) return false;
  if (session.email.toLowerCase() !== adminEmail.toLowerCase()) return false;
  if (!Number.isFinite(session.expiresAt) || session.expiresAt <= now) return false;
  return true;
}

export function scriptedCrossSiteBlocked(input: {
  method: string;
  secFetchSite: string | null;
  secFetchMode: string | null;
  secFetchDest: string | null;
}): boolean {
  const site = input.secFetchSite?.toLowerCase() ?? null;
  if (!site || site === "same-origin" || site === "none") return false;
  const topLevelGet =
    input.method.toUpperCase() === "GET" &&
    input.secFetchMode === "navigate" &&
    input.secFetchDest !== "object" &&
    input.secFetchDest !== "embed";
  return !topLevelGet;
}

export function originAllowed(
  origin: string | null,
  host: string | null,
  trustedOrigins: readonly string[],
): boolean {
  if (!origin) return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const exact = trustedOrigins.some((item) => {
    try {
      return new URL(item).origin === url.origin;
    } catch {
      return false;
    }
  });
  if (exact) return true;
  // Host-only match is not enough once a public origin is configured.
  // Otherwise http://desk.example.com would pass while BETTER_AUTH_URL is https.
  if (trustedOrigins.length > 0) return false;
  return Boolean(host && url.host.toLowerCase() === host.trim().toLowerCase());
}

export function decideDeskAccess(input: {
  admin: AdminMode;
  hasRequest: boolean;
  method: string;
  origin: string | null;
  host: string | null;
  secFetchSite: string | null;
  secFetchMode: string | null;
  secFetchDest: string | null;
  session: SessionClaim | null;
  now: number;
}): { allow: true } | { allow: false; status: 401 | 403 } {
  if (input.admin.state === "off") return { allow: true };
  if (input.admin.state === "misconfigured") return { allow: false, status: 401 };
  if (!input.hasRequest) return { allow: false, status: 401 };
  if (
    scriptedCrossSiteBlocked({
      method: input.method,
      secFetchSite: input.secFetchSite,
      secFetchMode: input.secFetchMode,
      secFetchDest: input.secFetchDest,
    })
  ) {
    return { allow: false, status: 403 };
  }
  const method = input.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    if (!originAllowed(input.origin, input.host, input.admin.config.trustedOrigins)) {
      return { allow: false, status: 403 };
    }
  }
  if (!sessionUsable(input.session, input.admin.config.email, input.now)) {
    return { allow: false, status: 401 };
  }
  return { allow: true };
}

export function isRegistrationPath(pathname: string): boolean {
  return /\/sign-up(\/|$)/.test(pathname);
}

export function isEmailSignInPath(pathname: string): boolean {
  return pathname.includes("/sign-in/email");
}

export function evaluateAuthPost(input: {
  method: string;
  pathname: string;
  origin: string | null;
  host: string | null;
  secFetchSite: string | null;
  secFetchMode: string | null;
  secFetchDest: string | null;
  trustedOrigins: readonly string[];
  enforceCsrf: boolean;
  enforceLoginLimit: boolean;
  emailRate: { allowed: boolean; retryAfterMs: number } | null;
  globalRate: { allowed: boolean; retryAfterMs: number } | null;
}): { action: "allow" } | { action: "deny"; status: 403 | 429; message: string; retryAfterMs: number } {
  const method = input.method.toUpperCase();
  if (isRegistrationPath(input.pathname) && method !== "GET" && method !== "HEAD") {
    return { action: "deny", status: 403, message: "Registration is disabled", retryAfterMs: 0 };
  }
  if (input.enforceCsrf) {
    if (
      scriptedCrossSiteBlocked({
        method,
        secFetchSite: input.secFetchSite,
        secFetchMode: input.secFetchMode,
        secFetchDest: input.secFetchDest,
      })
    ) {
      return { action: "deny", status: 403, message: "Forbidden", retryAfterMs: 0 };
    }
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      if (!originAllowed(input.origin, input.host, input.trustedOrigins)) {
        return { action: "deny", status: 403, message: "Forbidden", retryAfterMs: 0 };
      }
    }
  }
  if (input.enforceLoginLimit && isEmailSignInPath(input.pathname) && method === "POST") {
    const email = input.emailRate;
    const global = input.globalRate;
    if (!email || !global) {
      return { action: "deny", status: 429, message: "Too many attempts", retryAfterMs: LOGIN_WINDOW_MS };
    }
    if (!email.allowed || !global.allowed) {
      return {
        action: "deny",
        status: 429,
        message: "Too many attempts",
        retryAfterMs: Math.max(email.retryAfterMs, global.retryAfterMs),
      };
    }
  }
  return { action: "allow" };
}

export function loginAttemptKey(email: string | null | undefined): string {
  const normalized = (email ?? "").trim().toLowerCase();
  return normalized || "missing-email";
}

export class LoginRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max = LOGIN_EMAIL_MAX, windowMs = LOGIN_WINDOW_MS) {
    this.max = max;
    this.windowMs = windowMs;
  }

  peek(key: string, now: number, max = this.max): { allowed: boolean; retryAfterMs: number } {
    const recent = (this.buckets.get(key) ?? []).filter((at) => now - at < this.windowMs);
    this.buckets.set(key, recent);
    if (recent.length >= max) {
      return { allowed: false, retryAfterMs: Math.max(0, this.windowMs - (now - recent[0])) };
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  record(key: string, now: number): void {
    const recent = (this.buckets.get(key) ?? []).filter((at) => now - at < this.windowMs);
    recent.push(now);
    this.buckets.set(key, recent);
  }
}

export function emailRate(limiter: LoginRateLimiter, email: string | null, now: number) {
  return limiter.peek(`email:${loginAttemptKey(email)}`, now, LOGIN_EMAIL_MAX);
}

export function globalRate(limiter: LoginRateLimiter, now: number) {
  return limiter.peek("global", now, LOGIN_GLOBAL_MAX);
}

export function recordLoginFailure(limiter: LoginRateLimiter, email: string | null, now: number): void {
  limiter.record(`email:${loginAttemptKey(email)}`, now);
  limiter.record("global", now);
}

export function sanitizePublicText(text: string): string {
  if (
    /postgres(ql)?:\/\//i.test(text) ||
    /password|secret|api[_-]?key|bearer |authorization/i.test(text) ||
    /@[a-z0-9.-]+\.[a-z]{2,}/i.test(text)
  ) {
    return "Health check failed.";
  }
  const cleaned = text.replace(/[A-Za-z0-9+/=_-]{24,}/g, "[redacted]").slice(0, 180);
  return cleaned.trim() || "Health check failed.";
}

export type MarketDataState = "down" | "connecting" | "live" | "stale";
export type LossGuardPublic = "active" | "unavailable" | "unknown";

/**
 * Live-entry approval is separate from the stored runtime flag.
 * Paper mode is never eligible. A down or stale market is never eligible.
 * An unevaluated or unavailable loss guard is never eligible.
 */
export function entryReadiness(input: {
  liveMode: "PAPER" | "LIVE";
  liveEntries: boolean;
  runtimeEntriesBlocked: boolean;
  marketData: MarketDataState;
  lossGuard: LossGuardPublic;
}): { liveEntryEligible: boolean; entryBlockReasons: string[] } {
  const reasons: string[] = [];
  if (input.liveMode !== "LIVE") reasons.push("Paper mode. Live entries are not eligible.");
  if (input.liveEntries !== true) reasons.push("The trial gate does not allow a live entry.");
  if (input.runtimeEntriesBlocked) reasons.push("The stored runtime flag blocks new entries.");
  if (input.marketData !== "live") {
    reasons.push(`Market data is ${input.marketData}. A live entry is not approved.`);
  }
  if (input.lossGuard !== "active") {
    reasons.push("The loss guard is not active. A live entry is not approved.");
  }
  return { liveEntryEligible: reasons.length === 0, entryBlockReasons: reasons };
}

export function toPublicHealth(input: {
  ok: boolean;
  stale: boolean;
  entriesBlocked: boolean;
  liveMode: "PAPER" | "LIVE";
  liveEntries: boolean;
  reasons: string[];
  execution?: "paper" | "live-trial";
  marketData?: MarketDataState;
  marketTickAt?: string | null;
  marketError?: string | null;
  marketFresh?: boolean;
  lossGuard?: LossGuardPublic;
  kill?: boolean;
  trial?: "none" | "armed" | "killed" | "expired" | "released";
  /** Resolved live-trading lock. Omitted callers stay false. */
  liveTradingEnabled?: boolean;
  commit?: string | null;
  runtimeEntriesBlocked?: boolean;
}) {
  const execution = input.execution ?? (input.liveMode === "LIVE" ? "live-trial" : "paper");
  const paper = input.liveMode === "PAPER" && execution !== "live-trial";
  const reasons = input.reasons.map(sanitizePublicText);
  if (input.liveMode === "LIVE" && input.liveEntries === false && reasons.length === 0) {
    reasons.push("Live entries are off and no reason was recorded. Entries stay blocked.");
  }
  const commit = input.commit && /^[0-9a-f]{7,40}$/i.test(input.commit) ? input.commit : null;
  if (input.liveTradingEnabled === true) {
    reasons.push("LIVE_TRADING_ENABLED was ignored. Live trading stays off.");
  }
  const marketData = input.marketData ?? "down";
  const lossGuard = input.liveMode === "PAPER" ? "unknown" : (input.lossGuard ?? "unknown");
  const runtimeEntriesBlocked = input.runtimeEntriesBlocked ?? input.entriesBlocked;
  const readiness = entryReadiness({
    liveMode: input.liveMode,
    liveEntries: input.liveEntries,
    runtimeEntriesBlocked,
    marketData,
    lossGuard,
  });
  const entryBlockReasons = [...readiness.entryBlockReasons];
  let liveEntryEligible = readiness.liveEntryEligible;
  if (liveEntryEligible && input.marketFresh !== true) {
    liveEntryEligible = false;
    entryBlockReasons.push("Market data is not a fresh tick. A live entry is not approved.");
  }
  const tick = input.marketTickAt && Number.isFinite(Date.parse(input.marketTickAt)) ? new Date(input.marketTickAt).toISOString() : null;
  const marketError = input.marketError ? sanitizePublicText(input.marketError) : null;
  return {
    ok: input.ok,
    paper,
    liveTradingEnabled: false as const,
    liveMode: input.liveMode,
    liveEntries: input.liveEntries,
    execution,
    marketData,
    marketTickAt: tick,
    marketError: marketError === "Health check failed." ? "Market socket failed. No order was sent." : marketError,
    marketFresh: marketData === "live" && input.marketFresh === true,
    lossGuard,
    lossGuardEvaluation: input.liveMode === "PAPER" ? ("not_evaluated_paper_mode" as const) : ("evaluated" as const),
    kill: input.kill === true,
    trial: input.trial ?? "none",
    service: "shortline" as const,
    stale: input.stale,
    entriesBlocked: input.entriesBlocked,
    runtimeEntriesBlocked,
    liveEntryEligible,
    entryBlockReasons: entryBlockReasons.map(sanitizePublicText),
    commit,
    reasons,
  };
}

export function redactSensitiveText(text: string): string {
  if (
    /postgres(ql)?:\/\//i.test(text) ||
    /password|secret|api[_-]?key|bearer /i.test(text) ||
    /[0-9a-f]{32}:[0-9a-f]{64,}/i.test(text)
  ) {
    return "redacted";
  }
  return text.slice(0, 200);
}
