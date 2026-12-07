/**
 * GET /v2/profile is rejected for API keys from 19 August 2026
 * (docs.delta.exchange changelog, 19.08.26). It is not called.
 *
 * GET /v2/sub_accounts is a supported authenticated read. Each row is a user
 * object, and the published example includes margin_mode. The desk uses only
 * the row whose id is this wallet's user_id. Any other row is a different
 * account. PUT /v2/users/margin_mode changes the whole account and is never
 * called. If this read does not prove "isolated", arming and new entries stop.
 */
export const ACCOUNT_MARGIN_PATH = "/v2/sub_accounts";

export function marginModeFromSubaccounts(
  rows: unknown,
  walletUserId: number,
): { marginMode: string } | { error: string } {
  if (!Array.isArray(rows)) {
    return {
      error:
        "GET /v2/sub_accounts did not return a list. Margin mode is unverified. GET /v2/profile is not used. PUT /v2/users/margin_mode was not called.",
    };
  }
  const matches = rows.filter((row) => {
    if (!row || typeof row !== "object") return false;
    return Number((row as { id?: unknown }).id) === walletUserId;
  });
  if (matches.length !== 1) {
    return {
      error: `GET /v2/sub_accounts has no single user id ${walletUserId}. Set Isolated on that account in the Delta India UI and use that account's read+trade key. Margin mode was not changed.`,
    };
  }
  const mode = (matches[0] as { margin_mode?: unknown }).margin_mode;
  if (typeof mode !== "string" || mode.length === 0) {
    return {
      error: "The account row has no margin_mode. Set Isolated in the Delta India UI before arming. Nothing was changed.",
    };
  }
  return { marginMode: mode };
}
