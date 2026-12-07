/**
 * Create or repair the single administrator inside one transaction.
 * Statements name only the Better Auth tables "user", "session", and "account".
 * Shortline trading, audit, trial, and position tables are not referenced.
 */
import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";

export type AdminSyncResult = {
  removedUsers: number;
  outcome: "created" | "updated" | "unchanged";
};

export async function syncAdministrator(
  sql: Sql,
  input: { email: string; passwordHash: string; now?: Date },
): Promise<AdminSyncResult> {
  const email = input.email.trim().toLowerCase();
  const now = input.now ?? new Date();
  return sql.transaction(async (tx) => {
    const strangers = await tx.query<{ id: string }>(
      `select "id" from "user" where lower("email") <> $1`,
      [email],
    );
    if (strangers.length > 0) {
      await tx.query(
        `delete from "session" where "userId" in (select "id" from "user" where lower("email") <> $1)`,
        [email],
      );
      await tx.query(
        `delete from "account" where "userId" in (select "id" from "user" where lower("email") <> $1)`,
        [email],
      );
      await tx.query(`delete from "user" where lower("email") <> $1`, [email]);
    }

    const existing = await tx.query<{ id: string; email: string }>(
      `select "id", "email" from "user" where lower("email") = $1`,
      [email],
    );
    if (!existing[0]) {
      const userId = randomUUID();
      await tx.query(
        `insert into "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") values ($1, 'Administrator', $2, true, $3, $3)`,
        [userId, email, now],
      );
      await tx.query(
        `insert into "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt") values ($1, $2, 'credential', $2, $3, $4, $4)`,
        [randomUUID(), userId, input.passwordHash, now],
      );
      return { removedUsers: strangers.length, outcome: "created" };
    }

    const userId = existing[0].id;
    let changed = false;
    if (existing[0].email !== email) {
      await tx.query(`update "user" set "email" = $1, "updatedAt" = $2 where "id" = $3`, [email, now, userId]);
      changed = true;
    }
    const accounts = await tx.query<{ password: string | null }>(
      `select "password" from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [userId],
    );
    if (accounts.length === 0) {
      await tx.query(
        `insert into "account" ("id", "accountId", "providerId", "userId", "password", "createdAt", "updatedAt") values ($1, $2, 'credential', $2, $3, $4, $4)`,
        [randomUUID(), userId, input.passwordHash, now],
      );
      changed = true;
    } else if (accounts.some((row) => row.password !== input.passwordHash)) {
      await tx.query(
        `update "account" set "password" = $1, "updatedAt" = $2 where "userId" = $3 and "providerId" = 'credential'`,
        [input.passwordHash, now, userId],
      );
      await tx.query(`delete from "session" where "userId" = $1`, [userId]);
      changed = true;
    }
    return {
      removedUsers: strangers.length,
      outcome: changed ? "updated" : "unchanged",
    };
  });
}
