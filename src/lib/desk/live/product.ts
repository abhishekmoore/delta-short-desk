export const INDIA_API_ORIGIN = "https://api.india.delta.exchange";

/**
 * Delta India public catalog checked 2026-12-07: 251 live perpetuals, all
 * vanilla, all settling and quoting USD. There was no INR-settled futures symbol.
 * INR is the wallet asset. A USD-only wallet row is the same balance shown at the
 * fixed platform rate of 85 INR per USD, not a BTC or ETH cross rate.
 * An INR-settled vanilla perpetual is also accepted if the exchange lists one later.
 */
export function liveProductAllowed(input: {
  apiBase: string;
  settlingAsset: string;
  quotingAsset: string;
  contractType: string;
  notionalType: string;
  tradable: boolean;
  tradableReason: string | null;
}): { ok: true; note: string } | { ok: false; error: string } {
  const origin = input.apiBase.replace(/\/$/, "");
  if (origin !== INDIA_API_ORIGIN) {
    return { ok: false, error: "Live orders require the Delta India host api.india.delta.exchange." };
  }
  if (!input.tradable) {
    return { ok: false, error: input.tradableReason ?? "Product is not tradable." };
  }
  if (input.contractType !== "perpetual_futures" || input.notionalType !== "vanilla") {
    return { ok: false, error: "Live orders are vanilla perpetual futures only." };
  }
  const settling = input.settlingAsset.toUpperCase();
  const quoting = input.quotingAsset.toUpperCase();
  if (settling === "INR" && quoting === "INR") {
    return { ok: true, note: "INR-settled product." };
  }
  if (settling === "USD" && quoting === "USD") {
    return {
      ok: true,
      note: "Verified Delta India exception: catalog perpetuals settle in USD. Margin is the INR futures wallet.",
    };
  }
  return { ok: false, error: `Settlement ${settling || "unknown"} is not INR and is not the verified USD catalog.` };
}
