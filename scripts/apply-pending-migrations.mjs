// @ts-check
/**
 * Apply pending `migrations/*.sql` files once, in basename order, each in its
 * own transaction. A database that already recorded 0002–0005 only receives
 * later files such as 0001_auth.sql. Applied names are skipped. Nothing here
 * drops or rewrites an already-applied file.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pendingMigrations } from "./migration-plan.mjs";

/**
 * @param {string} dir
 * @param {{
 *   query: (text: string, params?: unknown[]) => Promise<{ rows?: ReadonlyArray<any> }>,
 *   transaction: (fn: (tx: {
 *     exec: (text: string) => Promise<unknown>,
 *     query: (text: string, params?: unknown[]) => Promise<unknown>,
 *   }) => Promise<void>) => Promise<void>,
 * }} db
 * @returns {Promise<string[]>}
 */
export async function applyPendingMigrations(dir, db) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  await db.query(
    "CREATE TABLE IF NOT EXISTS _migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const existing = await db.query("SELECT name FROM _migrations");
  const applied = (existing.rows ?? []).map((row) => String(row.name ?? ""));
  const pending = pendingMigrations(entries, applied);
  for (const { name } of pending) {
    const text = readFileSync(join(dir, name), "utf8");
    await db.transaction(async (tx) => {
      await tx.exec(text);
      await tx.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
    });
  }
  return pending.map((item) => item.name);
}
