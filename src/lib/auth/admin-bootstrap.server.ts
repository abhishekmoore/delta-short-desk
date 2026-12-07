import { hashPassword } from "better-auth/crypto";
import { getSql, ensureDbReady } from "../db";
import { readAdminMode, redactSensitiveText, viteAuthLeak, type EnabledAdmin } from "./admin-policy";
import { syncAdministrator } from "./admin-sync";

let pending: Promise<void> | null = null;

/**
 * Create or repair the single administrator. Safe to call on every process start.
 *
 * Off: no database work.
 * Misconfigured: log the problem list (no secret values) and return. The worker
 * still starts. Desk HTTP calls stay locked.
 * On: one transaction over "user", "session", and "account" only.
 *   - Same hash as last time: read-only. Sessions stay. No trading rows are written.
 *   - New or changed password hash: upsert the credential and drop that admin's sessions.
 *   - Any other auth user: delete that user and their sessions and accounts.
 * A failed transaction rolls back. Shortline tables are not in these statements.
 */
export function ensureSingleAdmin(): Promise<void> {
  pending ??= run().catch((error: unknown) => {
    pending = null;
    console.error(
      "[shortline] admin setup failed",
      redactSensitiveText(error instanceof Error ? error.message : "failed"),
    );
    throw error;
  });
  return pending;
}

async function credentialHash(config: EnabledAdmin): Promise<string> {
  if (config.password) return hashPassword(config.password);
  if (config.passwordHash) return config.passwordHash;
  throw new Error("admin password missing");
}

async function run(): Promise<void> {
  const mode = readAdminMode(process.env);
  if (mode.state === "off") return;
  if (mode.state === "misconfigured") {
    console.error(`[shortline] private admin misconfigured: ${mode.problems.join(" ")}`);
    return;
  }
  if (viteAuthLeak(process.env).length > 0) {
    console.error("[shortline] refusing admin bootstrap because a VITE_ variable carries an auth secret");
    return;
  }
  await ensureDbReady();
  const passwordHash = await credentialHash(mode.config);
  const result = await syncAdministrator(await getSql(), {
    email: mode.config.email,
    passwordHash,
  });
  if (result.removedUsers > 0) {
    console.info(`[shortline] removed ${result.removedUsers} non-admin auth user(s)`);
  }
  if (result.outcome === "created") console.info("[shortline] private administrator created");
  else if (result.outcome === "updated") console.info("[shortline] private administrator updated");
  else console.info("[shortline] private administrator ready");
}
