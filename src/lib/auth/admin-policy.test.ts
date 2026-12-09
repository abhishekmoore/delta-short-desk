import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  ADMIN_COOKIE_ATTRIBUTES,
  ADMIN_SESSION_SECONDS,
  LOGIN_EMAIL_MAX,
  LOGIN_GLOBAL_MAX,
  LOGIN_WINDOW_MS,
  LoginRateLimiter,
  SENSITIVE_DESK_OPERATIONS,
  decideDeskAccess,
  emailRate,
  evaluateAuthPost,
  globalRate,
  planAdminDirectory,
  originAllowed,
  parseHttpOrigin,
  privateAdminAuthOptions,
  readAdminMode,
  recordLoginFailure,
  sessionUsable,
  toPublicHealth,
  type AdminMode,
  type EnabledAdmin,
} from "./admin-policy.ts";

const SECRET = "s".repeat(32);
const PASSWORD = "correct-horse-battery";
const NOW = Date.parse("2026-12-07T12:00:00.000Z");

function enabledEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    SHORTLINE_ADMIN_EMAIL: "Admin@Shortline.Test",
    SHORTLINE_ADMIN_PASSWORD: PASSWORD,
    BETTER_AUTH_SECRET: SECRET,
    BETTER_AUTH_URL: "https://desk.example.com",
    ...extra,
  };
}

function enabled(): EnabledAdmin {
  const mode = readAdminMode(enabledEnv());
  assert.equal(mode.state, "on");
  if (mode.state !== "on") throw new Error("expected admin mode");
  return mode.config;
}

function adminOn(): AdminMode {
  return { state: "on", config: enabled() };
}

const sameOrigin = {
  hasRequest: true,
  method: "GET",
  origin: "https://desk.example.com",
  host: "desk.example.com",
  secFetchSite: "same-origin",
  secFetchMode: "cors",
  secFetchDest: "empty",
  now: NOW,
};

describe("private admin configuration", () => {
  it("stays off when no admin env is set, including the Vite auth flag", () => {
    assert.equal(readAdminMode({}).state, "off");
    assert.equal(readAdminMode({ VITE_AUTH_ENABLED: "true", GROK_AUTH_CLIENT_ID: "preview" }).state, "off");
    assert.equal(readAdminMode({ DATABASE_URL: "postgres://db.example/shortline" }).state, "off");
  });

  it("locks the desk when production requires admin but the account is incomplete", () => {
    const mode = readAdminMode({ SHORTLINE_REQUIRE_ADMIN: "true" });
    assert.equal(mode.state, "misconfigured");
    if (mode.state === "misconfigured") {
      assert.ok(mode.problems.some((line) => line.includes("SHORTLINE_ADMIN_EMAIL")));
      assert.ok(!mode.problems.some((line) => line.includes(PASSWORD) || line.includes(SECRET)));
    }
  });

  it("rejects a short password, a weak secret, and a secret copied into Vite", () => {
    assert.equal(
      readAdminMode(enabledEnv({ SHORTLINE_ADMIN_PASSWORD: "short" })).state,
      "misconfigured",
    );
    assert.equal(
      readAdminMode(enabledEnv({ BETTER_AUTH_SECRET: "too-short" })).state,
      "misconfigured",
    );
    const leaked = readAdminMode(
      enabledEnv({ VITE_PUBLIC_NOTE: PASSWORD, VITE_AUTH_ENABLED: "false" }),
    );
    assert.equal(leaked.state, "misconfigured");
  });

  it("enables one admin without putting the password in a client variable", () => {
    const config = enabled();
    assert.equal(config.email, "admin@shortline.test");
    assert.equal(config.baseURL, "https://desk.example.com");
    assert.deepEqual(config.trustedOrigins, ["https://desk.example.com"]);
    const options = privateAdminAuthOptions(config);
    assert.equal(options.emailAndPassword.enabled, true);
    assert.equal(options.emailAndPassword.disableSignUp, true);
    assert.equal(options.emailAndPassword.minPasswordLength, 12);
    assert.equal(options.session.expiresIn, ADMIN_SESSION_SECONDS);
    assert.equal(options.session.disableSessionRefresh, true);
    assert.equal(options.advancedCookies.httpOnly, true);
    assert.equal(options.advancedCookies.secure, true);
    assert.equal(options.advancedCookies.sameSite, "lax");
    assert.equal(ADMIN_COOKIE_ATTRIBUTES.path, "/");
    assert.equal("domain" in ADMIN_COOKIE_ATTRIBUTES, false);
    assert.equal(options.rateLimit.customRules["/sign-in/email"].max, LOGIN_EMAIL_MAX);
  });

  it("requires the public https origin when production admin is required", () => {
    const http = readAdminMode(
      enabledEnv({ SHORTLINE_REQUIRE_ADMIN: "true", BETTER_AUTH_URL: "http://desk.example.com" }),
    );
    assert.equal(http.state, "misconfigured");
    const https = readAdminMode(enabledEnv({ SHORTLINE_REQUIRE_ADMIN: "true" }));
    assert.equal(https.state, "on");
    if (https.state === "on") assert.equal(https.config.baseURL, "https://desk.example.com");
    assert.equal(parseHttpOrigin("https://desk.example.com/"), "https://desk.example.com");
    assert.equal(parseHttpOrigin("https://desk.example.com/desk"), null);
  });

  it("keeps a single configured email and drops every other user", () => {
    const plan = planAdminDirectory("admin@shortline.test", [
      { id: "a", email: "admin@shortline.test" },
      { id: "b", email: "other@shortline.test" },
    ]);
    assert.deepEqual(plan.removeUserIds, ["b"]);
  });
});

describe("desk access", () => {
  const session = { email: "admin@shortline.test", expiresAt: NOW + 60_000 };

  it("allows the dev desk when admin mode is off", () => {
    const decision = decideDeskAccess({
      ...sameOrigin,
      admin: { state: "off" },
      session: null,
    });
    assert.deepEqual(decision, { allow: true });
  });

  it("rejects unauthenticated access to every sensitive desk operation", () => {
    for (const operation of SENSITIVE_DESK_OPERATIONS) {
      assert.ok(operation);
      const decision = decideDeskAccess({
        ...sameOrigin,
        method: operation === "readDeskState" || operation === "readLivePanel" || operation === "readLiveAccount" ? "GET" : "POST",
        admin: adminOn(),
        session: null,
      });
      assert.equal(decision.allow, false);
      if (!decision.allow) assert.equal(decision.status, 401);
    }
  });

  it("allows the configured administrator and rejects a different account", () => {
    assert.equal(
      decideDeskAccess({ ...sameOrigin, admin: adminOn(), session }).allow,
      true,
    );
    const other = decideDeskAccess({
      ...sameOrigin,
      admin: adminOn(),
      session: { email: "other@shortline.test", expiresAt: NOW + 60_000 },
    });
    assert.equal(other.allow, false);
  });

  it("rejects an expired session", () => {
    assert.equal(sessionUsable(session, "admin@shortline.test", NOW), true);
    assert.equal(sessionUsable({ ...session, expiresAt: NOW }, "admin@shortline.test", NOW), false);
    const decision = decideDeskAccess({
      ...sameOrigin,
      admin: adminOn(),
      session: { ...session, expiresAt: NOW },
    });
    assert.deepEqual(decision, { allow: false, status: 401 });
  });

  it("blocks cross-site mutations and missing origins", () => {
    const cross = decideDeskAccess({
      ...sameOrigin,
      method: "POST",
      secFetchSite: "cross-site",
      secFetchMode: "cors",
      admin: adminOn(),
      session,
    });
    assert.deepEqual(cross, { allow: false, status: 403 });
    const missing = decideDeskAccess({
      ...sameOrigin,
      method: "POST",
      origin: null,
      admin: adminOn(),
      session,
    });
    assert.deepEqual(missing, { allow: false, status: 403 });
    const sibling = decideDeskAccess({
      ...sameOrigin,
      method: "POST",
      secFetchSite: "same-site",
      admin: adminOn(),
      session,
    });
    assert.equal(sibling.allow, false);
    assert.equal(
      originAllowed("https://desk.example.com", "127.0.0.1:8080", ["https://desk.example.com"]),
      true,
    );
    assert.equal(
      originAllowed("http://desk.example.com", "desk.example.com", ["https://desk.example.com"]),
      false,
    );
  });

  it("does not treat health as a desk operation", () => {
    assert.equal(SENSITIVE_DESK_OPERATIONS.includes("health" as never), false);
  });
});

describe("auth HTTP policy", () => {
  const base = {
    method: "POST",
    pathname: "/api/auth/sign-in/email",
    origin: "https://desk.example.com",
    host: "desk.example.com",
    secFetchSite: "same-origin",
    secFetchMode: "cors",
    secFetchDest: "empty",
    trustedOrigins: ["https://desk.example.com"],
    enforceCsrf: true,
    enforceLoginLimit: true,
    emailRate: { allowed: true, retryAfterMs: 0 },
    globalRate: { allowed: true, retryAfterMs: 0 },
  };

  it("disables public registration", () => {
    const decision = evaluateAuthPost({ ...base, pathname: "/api/auth/sign-up/email" });
    assert.equal(decision.action, "deny");
    if (decision.action === "deny") assert.equal(decision.status, 403);
  });

  it("rejects a cross-site login and a foreign origin", () => {
    const cross = evaluateAuthPost({ ...base, secFetchSite: "cross-site" });
    assert.equal(cross.action, "deny");
    const foreign = evaluateAuthPost({ ...base, origin: "https://evil.example" });
    assert.equal(foreign.action, "deny");
    if (foreign.action === "deny") assert.equal(foreign.status, 403);
  });

  it("rate-limits repeated login attempts and allows a fresh window", () => {
    const limiter = new LoginRateLimiter(LOGIN_EMAIL_MAX, LOGIN_WINDOW_MS);
    for (let i = 0; i < LOGIN_EMAIL_MAX; i += 1) recordLoginFailure(limiter, "admin@shortline.test", NOW);
    const blocked = evaluateAuthPost({
      ...base,
      emailRate: emailRate(limiter, "admin@shortline.test", NOW),
      globalRate: globalRate(limiter, NOW),
    });
    assert.equal(blocked.action, "deny");
    if (blocked.action === "deny") assert.equal(blocked.status, 429);
    const later = NOW + LOGIN_WINDOW_MS;
    const open = evaluateAuthPost({
      ...base,
      emailRate: emailRate(limiter, "admin@shortline.test", later),
      globalRate: globalRate(limiter, later),
    });
    assert.equal(open.action, "allow");
    const globalLimiter = new LoginRateLimiter();
    for (let i = 0; i < LOGIN_GLOBAL_MAX; i += 1) {
      recordLoginFailure(globalLimiter, `user${i}@shortline.test`, NOW);
    }
    assert.equal(globalRate(globalLimiter, NOW).allowed, false);
    assert.equal(emailRate(globalLimiter, "admin@shortline.test", NOW).allowed, true);
  });

  it("allows a same-origin login that is still under the limit", () => {
    assert.equal(evaluateAuthPost(base).action, "allow");
  });
});

describe("public health", () => {
  it("drops worker identity, secrets, and account material", () => {
    const body = toPublicHealth({
      ok: false,
      stale: true,
      entriesBlocked: true,
      liveMode: "PAPER",
      liveEntries: false,
      reasons: [
        "Worker heartbeat is stale.",
        "connect failed postgres://shortline:secret-pass@127.0.0.1:5432/shortline",
        "owner hds-x2qriasfh7yc-owner-364",
      ],
    });
    assert.equal(body.liveTradingEnabled, false);
    assert.equal(body.paper, true);
    assert.equal("worker" in body, false);
    assert.equal("owner" in body, false);
    assert.equal(body.reasons[0], "Worker heartbeat is stale.");
    assert.equal(body.reasons[1], "Health check failed.");
    assert.equal(body.reasons[2].includes("hds-x2qriasfh7yc"), false);
    assert.equal(JSON.stringify(body).includes("secret-pass"), false);
  });

  it("reports paper only for paper mode and refuses an empty live-entry block", () => {
    const paper = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      liveMode: "PAPER",
      liveEntries: false,
      execution: "paper",
      marketData: "down",
      lossGuard: "unknown",
      kill: false,
      trial: "none",
      reasons: ["Paper mode. No live trial is armed."],
    });
    assert.equal(paper.paper, true);
    assert.equal(paper.execution, "paper");
    assert.equal(paper.liveTradingEnabled, false);
    assert.equal(paper.liveEntries, false);

    const killed = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: true,
      liveMode: "LIVE",
      liveEntries: false,
      execution: "live-trial",
      marketData: "live",
      lossGuard: "active",
      kill: true,
      trial: "killed",
      liveTradingEnabled: false,
      commit: "not-a-commit",
      reasons: ["Kill switch is on. New entries are blocked."],
    });
    assert.equal(killed.paper, false);
    assert.equal(killed.execution, "live-trial");
    assert.equal(killed.liveTradingEnabled, false);
    assert.equal(killed.marketData, "live");
    assert.equal(killed.lossGuard, "active");
    assert.equal(killed.kill, true);
    assert.equal(killed.trial, "killed");
    assert.equal(killed.commit, null);
    assert.match(killed.reasons.join(" "), /Kill switch/);

    const expired = toPublicHealth({
      ok: false,
      stale: true,
      entriesBlocked: true,
      liveMode: "LIVE",
      liveEntries: false,
      execution: "live-trial",
      marketData: "stale",
      lossGuard: "unavailable",
      kill: false,
      trial: "expired",
      reasons: ["One-hour trial has expired. New entries are off. The open position is still managed."],
    });
    assert.equal(expired.paper, false);
    assert.equal(expired.trial, "expired");
    assert.equal(expired.lossGuard, "unavailable");
    assert.match(expired.reasons[0], /expired/);

    const armed = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      liveMode: "LIVE",
      liveEntries: true,
      execution: "live-trial",
      marketData: "connecting",
      lossGuard: "active",
      kill: false,
      trial: "armed",
      commit: "f39be4a529e9a27042fbb5a764c01502369b27b4",
      reasons: [],
    });
    assert.equal(armed.paper, false);
    assert.equal(armed.liveEntries, true);
    assert.deepEqual(armed.reasons, []);
    assert.equal(armed.commit, "f39be4a529e9a27042fbb5a764c01502369b27b4");
    assert.equal(armed.marketData, "connecting");

    const missing = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: true,
      liveMode: "LIVE",
      liveEntries: false,
      reasons: [],
    });
    assert.equal(missing.paper, false);
    assert.equal(missing.liveMode, "LIVE");
    assert.equal(missing.liveEntries, false);
    assert.equal(missing.reasons.length > 0, true);
    assert.match(missing.reasons[0], /no reason was recorded/);

    const released = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      liveMode: "PAPER",
      liveEntries: false,
      execution: "paper",
      trial: "released",
      lossGuard: "unknown",
      reasons: ["Paper mode. No live trial is armed."],
    });
    assert.equal(released.paper, true);
    assert.equal(released.trial, "released");
    assert.equal(released.liveTradingEnabled, false);

    const advertised = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      liveMode: "PAPER",
      liveEntries: false,
      liveTradingEnabled: true,
      reasons: ["Paper mode. No live trial is armed."],
    });
    assert.equal(advertised.liveTradingEnabled, false);
    assert.equal(advertised.paper, true);
    assert.match(advertised.reasons.join(" "), /LIVE_TRADING_ENABLED was ignored/);

    const deployed = "48e527320f7b7698d384a22893396cd9c3ab2bf5";
    const paperReady = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      runtimeEntriesBlocked: false,
      liveMode: "PAPER",
      liveEntries: false,
      execution: "paper",
      marketData: "live",
      marketFresh: true,
      marketTickAt: "2026-12-09T12:00:00.000Z",
      lossGuard: "active",
      trial: "released",
      commit: deployed,
      reasons: ["Paper mode. No live trial is armed."],
    });
    assert.equal(paperReady.lossGuard, "unknown");
    assert.equal(paperReady.lossGuardEvaluation, "not_evaluated_paper_mode");
    assert.equal(paperReady.liveEntryEligible, false);
    assert.equal(paperReady.commit, deployed);
    assert.match(paperReady.entryBlockReasons.join(" "), /Paper mode/);

    const down = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      runtimeEntriesBlocked: false,
      liveMode: "LIVE",
      liveEntries: true,
      execution: "live-trial",
      marketData: "down",
      marketFresh: false,
      lossGuard: "active",
      trial: "armed",
      commit: "not a sha",
      reasons: [],
    });
    assert.equal(down.liveEntryEligible, false);
    assert.equal(down.commit, null);
    assert.match(down.entryBlockReasons.join(" "), /Market data is down/);

    const eligible = toPublicHealth({
      ok: true,
      stale: false,
      entriesBlocked: false,
      runtimeEntriesBlocked: false,
      liveMode: "LIVE",
      liveEntries: true,
      execution: "live-trial",
      marketData: "live",
      marketFresh: true,
      marketTickAt: "2026-12-09T12:00:00.000Z",
      lossGuard: "active",
      trial: "armed",
      commit: deployed,
      reasons: [],
    });
    assert.equal(eligible.liveEntryEligible, true);
    assert.equal(eligible.liveTradingEnabled, false);
  });
});

describe("wiring", () => {
  it("does not import the preview broker from the admin policy", () => {
    const source = readFileSync(new URL("./admin-policy.ts", import.meta.url), "utf8");
    assert.equal(source.includes('from "./preview"'), false);
    assert.equal(source.includes("PREVIEW_CLIENT"), false);
  });

  it("uses the private options and does not attach the broker when admin is on", () => {
    const source = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
    assert.match(source, /privateAdminAuthOptions\(privateAdmin\)/);
    assert.match(source, /adminAuth\?\.secret \?\? env\("BETTER_AUTH_SECRET"\) \?\? previewAuthSecret\(\)/);
    assert.match(source, /const lockBroker = adminMode\.state !== "off"/);
    assert.match(source, /env\("VITE_AUTH_ENABLED"\) === "false" \|\| lockBroker/);
    assert.match(source, /lockBroker \? \[\] : \[gateIdentitySessions\(\)\]/);
    assert.match(source, /lockBroker \? \[\] : grokOAuthPlugin \? \[grokOAuthPlugin\] : \[\]/);
    assert.match(source, /lockBroker \? \[\] : \[bearer\(\)\]/);
  });

  it("protects every sensitive desk server function and leaves the gate public", () => {
    const source = readFileSync(new URL("../desk/server.ts", import.meta.url), "utf8");
    for (const name of SENSITIVE_DESK_OPERATIONS) {
      const start = source.indexOf(`export const ${name}`);
      assert.ok(start >= 0, name);
      const next = source.indexOf("export const", start + 10);
      const body = source.slice(start, next === -1 ? source.length : next);
      assert.match(body, /protectDesk\(/);
    }
    const gate = source.slice(source.indexOf("export const readDeskGate"));
    assert.doesNotMatch(gate, /protectDesk\(/);
  });

  it("publishes health through the allowlist", () => {
    const source = readFileSync(new URL("../../routes/api/health.ts", import.meta.url), "utf8");
    assert.match(source, /toPublicHealth/);
    assert.match(source, /gate\.reasons/);
    assert.match(source, /loadMarketPublication/);
    assert.match(source, /observePublishedMarket/);
    assert.doesNotMatch(source, /marketFeedStatus/);
    assert.match(source, /gate\.manageExchange \? readLossGuard\(\) : "unknown"/);
    assert.match(source, /trialPhase/);
    assert.match(source, /liveTradingEnabled: config\.liveTradingEnabled/);
    assert.doesNotMatch(source, /paper:\s*true/);
    assert.doesNotMatch(source, /worker:/);
  });
});
