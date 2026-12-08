/**
 * Delta India documents /v2/sub_accounts as a parent-account listing, not as
 * a guaranteed representation of the authenticated main account. An empty
 * list is therefore valid for a main account with no sub-accounts.
 *
 * /v2/users/trading_preferences provides the authenticated user_id, but not
 * margin_mode. For a main account, an operator must explicitly attest the
 * margin mode after checking the Delta UI. This is deliberately separate from
 * API identity verification. Never infer isolated from an empty list.
 *
 * The optional sub-account row, when present and matching, remains the
 * authoritative API-provided margin_mode. No write endpoint is called here.
 */
export const ACCOUNT_MARGIN_PATH = "/v2/sub_accounts";
export const ACCOUNT_PREFERENCES_PATH = "/v2/users/trading_preferences";

export type MarginResolution =
  | { marginMode: string; source: "sub_account_api" | "manual_main_account_attestation" }
  | { error: string };

export function authenticatedUserIdFromTradingPreferences(body: unknown): number | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const outer = body as Record<string, unknown>;
  const result = outer.result && typeof outer.result === "object" && !Array.isArray(outer.result)
    ? outer.result as Record<string, unknown>
    : outer;
  const id = Number(result.user_id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function marginModeFromSubaccounts(
  rows: unknown,
  walletUserId: number,
  preferences: unknown,
  manualMainAccountConfirmation: string | undefined,
): MarginResolution {
  if (!Array.isArray(rows)) {
    return { error: "GET /v2/sub_accounts did not return a list. Margin mode is unverified." };
  }
  const preferencesUserId = authenticatedUserIdFromTradingPreferences(preferences);
  if (preferencesUserId == null || preferencesUserId !== walletUserId) {
    return {
      error: `Authenticated identity could not be verified: trading_preferences user_id does not match wallet user_id ${walletUserId}. New entries remain blocked.`,
    };
  }

  const matches = rows.filter((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    return Number((row as { id?: unknown }).id) === walletUserId;
  });
  if (matches.length > 1) {
    return { error: `GET /v2/sub_accounts returned duplicate rows for user_id ${walletUserId}. Margin mode is unverified.` };
  }
  if (matches.length === 1) {
    const mode = (matches[0] as { margin_mode?: unknown }).margin_mode;
    if (typeof mode !== "string" || !mode.length) {
      return { error: "The matching sub-account row has no margin_mode. New entries remain blocked." };
    }
    return { marginMode: mode, source: "sub_account_api" };
  }

  if (rows.length === 0 && manualMainAccountConfirmation === "isolated") {
    return { marginMode: "isolated", source: "manual_main_account_attestation" };
  }
  return {
    error: rows.length === 0
      ? "Main account identity verified; /v2/sub_accounts is empty as expected. Margin mode is not exposed by the documented read-only main-account API. Set DELTA_MARGIN_MODE_MANUAL_CONFIRMATION=isolated only after verifying Isolated in the Delta India UI."
      : `GET /v2/sub_accounts has no row matching wallet user_id ${walletUserId}. Margin mode is unverified.`,
  };
}
