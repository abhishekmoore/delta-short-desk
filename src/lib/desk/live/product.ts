export const INDIA_API_ORIGIN = "https://api.india.delta.exchange";

/**
 * Delta India public product BTCUSD, read 2026-12-09 with no API key:
 * perpetual_futures, vanilla, quoting USD, settling USD, contract_value 0.001,
 * description says settled and margined in US Dollar. contract_unit_currency
 * BTC is the quantity unit, not the settlement asset.
 * https://docs.delta.exchange/ still has a product table that says id 27 is
 * margined and settled in INR. That contradiction is why position PnL is not
 * read as USD or INR. Live mark PnL uses the operator rate only when both
 * asset objects are USD, and it does not use 85. There is no USDINR endpoint
 * in the swagger file. An INR/INR vanilla perpetual is accepted without that
 * conversion. A symbol name is not a currency.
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
      note: "Catalog asset objects are USD/USD. Position PnL currency is not proven. The INR futures wallet is a separate row.",
    };
  }
  return { ok: false, error: `Settlement ${settling || "unknown"} is not INR and is not the USD catalog.` };
}
