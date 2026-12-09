export const INDIA_API_ORIGIN = "https://api.india.delta.exchange";

/**
 * Delta India public product BTCUSD, read 2026-12-09 with no API key:
 * perpetual_futures, vanilla, quoting USD, settling USD, contract_value 0.001.
 * The swagger file has no USDINR endpoint. Live mark PnL uses the operator
 * rate only when the contract currency is USD, and it does not use 85.
 * An INR-settled vanilla perpetual is accepted without that conversion.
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
