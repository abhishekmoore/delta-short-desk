import { fetchProducts, fetchTickers } from "../delta.ts";
import { feeBpsFromSpec, indexSpecs } from "../specs.ts";
import type { DeskView } from "../types.ts";
import { assessTrial, type TrialRow } from "./gate.ts";
import { createDeltaExchange } from "./http.ts";
import { auditLive, loadLastAudit } from "./persist.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { runLiveSession, type LiveIntent } from "./session.ts";

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function maybeRunLive(input: { view: DeskView; trial: TrialRow; now: number }): Promise<void> {
  const key = process.env.DELTA_API_KEY?.trim() ?? "";
  const secret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (!key || !secret) {
    await auditLive("live-error", { message: "DELTA_API_KEY or DELTA_API_SECRET is missing. No order was sent." });
    return;
  }
  const gate = assessTrial({
    unlock: process.env.DESK_LIVE_UNLOCK,
    trial: input.trial,
    now: input.now,
    killed: input.trial.killedAt != null,
  });
  if (!gate.manageExchange) return;

  const tickers = await fetchTickers(INDIA_API_ORIGIN);
  const bySymbol = new Map(tickers.map((row) => [String(row.symbol ?? "").toUpperCase(), row]));
  const products = await fetchProducts(INDIA_API_ORIGIN);
  const cap = num(process.env.LIVE_MAX_LEVERAGE) || 2;
  const specs = indexSpecs(products, cap);
  const proposal = input.view.proposal;
  const symbol = proposal?.symbol ?? null;
  const spec = symbol ? specs.get(symbol) : undefined;
  const ticker = symbol ? bySymbol.get(symbol) : undefined;
  const risk = input.view.risk;
  const approved = risk?.outcome === "APPROVE" || risk?.outcome === "APPROVE_WITH_REDUCED_SIZE";
  const last = await loadLastAudit("live-pass").catch(() => null);
  const heldSymbol = typeof last?.payload.positionSymbol === "string" ? last.payload.positionSymbol : null;
  const heldStop = num(last?.payload.stopUsd);
  const feeBps = proposal?.feeBps ?? feeBpsFromSpec(spec, 5);
  const intent: LiveIntent = {
    apiBase: INDIA_API_ORIGIN,
    now: input.now,
    cycleBucket: Math.floor(input.now / 60_000),
    trialId: input.trial.id,
    entriesAllowed: gate.entriesAllowed,
    kill: input.trial.killedAt != null,
    armedAvailableInr: input.trial.armedAvailableInr,
    armedTotalInr: input.trial.armedTotalInr,
    heldSymbol,
    heldStopUsd: heldStop > 0 ? heldStop : null,
    tickSize: spec?.tickSize && spec.tickSize > 0 ? spec.tickSize : null,
    symbol,
    productId: spec?.productId ?? null,
    settlingAsset: spec?.settlingAsset ?? "",
    quotingAsset: spec?.quotingAsset ?? "",
    contractType: spec?.contractType ?? "",
    notionalType: spec?.notionalType ?? "",
    tradable: spec?.tradable ?? false,
    tradableReason: spec?.reason ?? null,
    entryUsd: proposal?.entry ?? null,
    stopUsd: proposal?.stop ?? null,
    takeProfitUsd: proposal?.tp1 ?? null,
    contractValue: spec?.contractValue ?? proposal?.contractValue ?? null,
    initialMargin: spec?.initialMargin ?? null,
    exchangeLeverageCap: proposal?.maxExchangeLeverage ?? spec?.maxExchangeLeverage ?? 1,
    configuredLeverageCap: cap,
    feeRate: feeBps / 10_000,
    fundingRate: Math.max(0, num(ticker?.funding_rate)),
    slippageBps: proposal?.slippageBps ?? 5,
    minQty: spec?.minOrderSize ?? proposal?.minOrderSize ?? 1,
    maxQty: spec?.positionSizeLimit ?? proposal?.positionSizeLimit ?? null,
    riskApproved: gate.entriesAllowed && approved && proposal?.action === "ENTER_SHORT",
    riskApprovedQty: risk?.approvedQty ?? 0,
  };
  const exchange = createDeltaExchange({ apiBase: INDIA_API_ORIGIN, apiKey: key, apiSecret: secret });
  const result = await runLiveSession(exchange, intent);
  await auditLive("live-pass", result);
}
