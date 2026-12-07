import { getRequest } from "@tanstack/react-start/server";
import {
  decideDeskAccess,
  readAdminMode,
  type DeskGate,
  type SessionClaim,
} from "./admin-policy";
import { CrossSiteRequestError } from "./isolation.server";
import { auth } from "./server";
import { UnauthorizedError } from "./verify.server";

function header(request: Request | null, name: string): string | null {
  return request?.headers.get(name) ?? null;
}

export function sessionClaim(
  session: { user: { email: string }; session: { expiresAt: Date | string | number } } | null,
): SessionClaim | null {
  if (!session?.user?.email) return null;
  const raw = session.session.expiresAt;
  const expiresAt =
    raw instanceof Date ? raw.getTime() : typeof raw === "number" ? raw : Date.parse(String(raw));
  return { email: session.user.email, expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0 };
}

async function loadDeskSession(request: Request): Promise<SessionClaim | null> {
  if (readAdminMode(process.env).state !== "on") return null;
  const result = await auth.api.getSession({ headers: request.headers });
  return sessionClaim(result);
}

function requestDecision(request: Request | null, session: SessionClaim | null) {
  return decideDeskAccess({
    admin: readAdminMode(process.env),
    hasRequest: Boolean(request),
    method: request?.method ?? "GET",
    origin: header(request, "origin"),
    host: header(request, "host"),
    secFetchSite: header(request, "sec-fetch-site"),
    secFetchMode: header(request, "sec-fetch-mode"),
    secFetchDest: header(request, "sec-fetch-dest"),
    session,
    now: Date.now(),
  });
}

/** Desk reads and live controls. No-op when private admin is not configured. */
export async function requireDeskOperator(): Promise<void> {
  const request = getRequest();
  const mode = readAdminMode(process.env);
  const session = request && mode.state === "on" ? await loadDeskSession(request) : null;
  const decision = requestDecision(request, session);
  if (!decision.allow) {
    if (decision.status === 403) throw new CrossSiteRequestError();
    throw new UnauthorizedError();
  }
}

/** Public gate. It does not return the admin email, secret, or desk book. */
export async function currentDeskGate(): Promise<DeskGate> {
  const mode = readAdminMode(process.env);
  if (mode.state === "off") return { kind: "desk", adminRequired: false };
  if (mode.state !== "on") return { kind: "unavailable" };
  const request = getRequest();
  const session = request ? await loadDeskSession(request) : null;
  const decision = requestDecision(request, session);
  if (!decision.allow) return { kind: "login" };
  return { kind: "desk", adminRequired: true };
}
