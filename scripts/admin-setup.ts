import { readAdminMode } from "../src/lib/auth/admin-policy.ts";

const mode = readAdminMode(process.env);
if (mode.state === "off") {
  console.error(
    "Private admin is off. Set SHORTLINE_ADMIN_EMAIL, SHORTLINE_ADMIN_PASSWORD or SHORTLINE_ADMIN_PASSWORD_HASH, BETTER_AUTH_SECRET, and BETTER_AUTH_URL.",
  );
  process.exit(1);
}
if (mode.state === "misconfigured") {
  console.error(mode.problems.join("\n"));
  process.exit(1);
}

const { ensureSingleAdmin } = await import("../src/lib/auth/admin-bootstrap.server.ts");
await ensureSingleAdmin();
console.log("Private administrator is ready. LIVE_TRADING_ENABLED was not changed. No order was placed.");
