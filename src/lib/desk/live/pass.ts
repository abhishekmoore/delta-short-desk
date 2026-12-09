import { fetchProducts, fetchTickers } from "../delta.ts";
import { feeBpsFromSpec, indexSpecs } from "../specs.ts";
import type { DeskView } from "../types.ts";
import { assessTrial, type TrialRow } from "./gate.ts";
import { createDeltaExchange } from "./http.ts";
import { auditLive, loadLastAudit, loadRecentCloseLosses, loadTrial } from "./persist.ts";
import { INDIA_API_ORIGIN } from "./product.ts";
import { countConsecutiveLosingCloses, readRiskPolicy, type LiveRiskPolicy } from "./risk-policy.ts";
import { entryAllowed } from "./safety.ts";
import { runLiveSession, type LiveExchange, type LiveIntent, type LiveReport } from "./session.ts";
import { currentLeaseEpoch, gateLivePost, renewAdminLease } from "./authority.ts";
import { bindConfirmedShort, markConfirmedFlat, stopIntentBinds } from "./token.ts";
import { managementLockHeld, readManagementToken, stateDirFromEnv, writeManagementToken } from "./token-store.ts";

function num(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export type LivePassDeps = {
  fetchTickers: typeof fetchTickers;
  fetchProducts: typeof fetchProducts;
  loadLastAudit: typeof loadLastAudit;
  auditLive: typeof auditLive;
  createExchange: typeof createDeltaExchange;
  run: (exchange: LiveExchange, intent: LiveIntent) => Promise<LiveReport>;
  loadRecentCloseLosses: typeof loadRecentCloseLosses;
  readPolicy: (env: Record<string, string | undefined>) => ReturnType<typeof readRiskPolicy>;
};

/**
 * Public market data is required for a new entry and is not required to
 * reconcile a position that is already on the exchange. A ticker, product, or
 * candle failure must not skip that reconciliation.
 */
export async function maybeRunLive(
  input: { view: DeskView; trial: TrialRow; now: number; blockNewEntries?: boolean },
  deps?: Partial<LivePassDeps>,
): Promise<void> {
  const loadAudit = deps?.loadLastAudit ?? loadLastAudit;
  const writeAudit = deps?.auditLive ?? auditLive;
  const run = deps?.run ?? runLiveSession;
  const key = process.env.DELTA_API_KEY?.trim() ?? "";
  const secret = process.env.DELTA_API_SECRET?.trim() ?? "";
  if (!key || !secret) {
    await writeAudit("live-error", { message: "DELTA_API_KEY or DELTA_API_SECRET is missing. No order was sent." });
    return;
  }
  const gate = assessTrial({
    unlock: process.env.DESK_LIVE_UNLOCK,
    trial: input.trial,
    now: input.now,
    killed: input.trial.killedAt != null,
  });
  if (!gate.manageExchange) return;

  let marketError: string | null = null;
  let tickers: Awaited<ReturnType<typeof fetchTickers>> = [];
  let products: Awaited<ReturnType<typeof fetchProducts>> = [];
  try {
    const loadTickers = deps?.fetchTickers ?? fetchTickers;
    const loadProducts = deps?.fetchProducts ?? fetchProducts;
    tickers = await loadTickers(INDIA_API_ORIGIN);
    products = await loadProducts(INDIA_API_ORIGIN);
  } catch (error) {
    marketError = error instanceof Error ? error.message : "Market data unavailable.";
  }
  const marketOk = marketError == null;
  const bySymbol = new Map(tickers.map((row) => [String(row.symbol ?? "").toUpperCase(), row]));
  const policyResult = (deps?.readPolicy ?? readRiskPolicy)(process.env);
  const policy: LiveRiskPolicy | null = policyResult.ok ? policyResult.policy : null;
  const catalogCap = policy?.leverageCap ?? 1;
  const specs = marketOk ? indexSpecs(products, catalogCap) : new Map();
  const proposal = input.view.proposal;
  const last = await loadAudit("live-pass").catch(() => null);
  const heldSymbol = typeof last?.payload.positionSymbol === "string" ? last.payload.positionSymbol : null;
  const heldStop = num(last?.payload.stopUsd);
  const symbol = proposal?.symbol ?? null;
  const spec = symbol ? specs.get(symbol) : undefined;
  const ticker = symbol ? bySymbol.get(symbol) : undefined;
  const heldSpec = heldSymbol ? specs.get(heldSymbol) : undefined;
  const risk = input.view.risk;
  const approved = risk?.outcome === "APPROVE" || risk?.outcome === "APPROVE_WITH_REDUCED_SIZE";
  const proposalReady = Boolean(spec && ticker && proposal?.entry != null && proposal.stop != null);
  const allowEntry = entryAllowed({
    gateEntries: gate.entriesAllowed,
    blockNewEntries: input.blockNewEntries === true,
    marketOk,
    proposalReady,
    riskApproved: approved && proposal?.action === "ENTER_SHORT",
  });
  let consecutiveLosingCloses: number | null = null;
  if (policy) {
    try {
      const loadCloses = deps?.loadRecentCloseLosses ?? loadRecentCloseLosses;
      const loaded = await loadCloses();
      if (!loaded.known) consecutiveLosingCloses = null;
      else {
        const streak = countConsecutiveLosingCloses(loaded.closes);
        consecutiveLosingCloses = streak.known ? streak.streak : null;
      }
    } catch {
      consecutiveLosingCloses = null;
    }
  }
  const feeBps = proposal?.feeBps ?? feeBpsFromSpec(spec, 5);
  const intent: LiveIntent = {
    apiBase: INDIA_API_ORIGIN,
    now: input.now,
    cycleBucket: Math.floor(input.now / 60_000),
    trialId: input.trial.id,
    entriesAllowed: gate.entriesAllowed && !input.blockNewEntries && marketOk,
    kill: input.trial.killedAt != null,
    armedAt: input.trial.armedAt,
    requireFreshPositionData: true,
    heldProductId: heldSpec?.productId ?? null,
    armedAvailableInr: input.trial.armedAvailableInr,
    armedTotalInr: input.trial.armedTotalInr,
    heldSymbol,
    heldStopUsd: heldStop > 0 ? heldStop : null,
    tickSize: heldSymbol
      ? heldSpec?.tickSize && heldSpec.tickSize > 0 ? heldSpec.tickSize : null
      : spec?.tickSize && spec.tickSize > 0 ? spec.tickSize : null,
    symbol: marketOk ? symbol : heldSymbol,
    productId: heldSymbol ? heldSpec?.productId ?? null : spec?.productId ?? null,
    settlingAsset: spec?.settlingAsset ?? "",
    quotingAsset: spec?.quotingAsset ?? "",
    contractType: spec?.contractType ?? "",
    notionalType: spec?.notionalType ?? "",
    tradable: spec?.tradable ?? false,
    tradableReason: spec?.reason ?? null,
    entryUsd: proposal?.entry ?? null,
    stopUsd: proposal?.stop ?? (heldStop > 0 ? heldStop : null),
    takeProfitUsd: proposal?.tp1 ?? null,
    contractValue: heldSymbol
      ? heldSpec?.contractValue ?? null
      : spec?.contractValue ?? proposal?.contractValue ?? null,
    initialMargin: spec?.initialMargin ?? null,
    exchangeLeverageCap: proposal?.maxExchangeLeverage ?? spec?.maxExchangeLeverage ?? 1,
    configuredLeverageCap: policy?.leverageCap ?? 0,
    feeRate: feeBps / 10_000,
    fundingRate: Math.max(0, num(ticker?.funding_rate)),
    slippageBps: proposal?.slippageBps ?? 5,
    minQty: spec?.minOrderSize ?? proposal?.minOrderSize ?? 1,
    maxQty: spec?.positionSizeLimit ?? proposal?.positionSizeLimit ?? null,
    riskApproved: allowEntry,
    riskApprovedQty: risk?.approvedQty ?? 0,
    riskPolicy: policy,
    consecutiveLosingCloses,
    trialExpired: input.now >= input.trial.expiresAt,
    killLatched: async () => {
      const row = await loadTrial();
      return row == null || row.killedAt != null || row.releasedAt != null;
    },
    holdLease: async () => currentLeaseEpoch() != null && (await renewAdminLease()),
    authorizePost: (post) => gateLivePost(post),
  };
  const dir = stateDirFromEnv();
  if (dir && managementLockHeld()) {
    const token = await readManagementToken(dir);
    if (token && token.trialId === input.trial.id && token.releasedAt == null) {
      // Reserve the next generation before an entry so its first stop ID
      // remains the same after the exchange confirms the new short.
      intent.shortGeneration =
        token.confirmedShortSize == null || token.flatAt != null
          ? token.shortGeneration + 1
          : token.shortGeneration;
      if (token.productId != null) intent.heldProductId = token.productId;
      if (
        token.stopIntent &&
        token.productId != null &&
        token.productSymbol &&
        token.confirmedShortSize != null &&
        stopIntentBinds(
          token,
          token.stopIntent,
          { productId: token.productId, symbol: token.productSymbol, size: token.confirmedShortSize },
          input.now,
        )
      ) {
        intent.heldSymbol = token.stopIntent.productSymbol;
        intent.heldStopUsd = token.stopIntent.stopPriceUsd;
        if (intent.stopUsd == null) intent.stopUsd = token.stopIntent.stopPriceUsd;
      }
    }
  }
  const openExchange = deps?.createExchange ?? createDeltaExchange;
  const exchange = openExchange({ apiBase: INDIA_API_ORIGIN, apiKey: key, apiSecret: secret });
  const result = await run(exchange, intent);
  if (dir && managementLockHeld() && result.positionConfirmed === true) {
    const token = await readManagementToken(dir);
    if (token && token.trialId === input.trial.id && token.releasedAt == null && token.inflight == null) {
      if (result.position && result.position.size < 0) {
        await writeManagementToken(
          dir,
          bindConfirmedShort(
            token,
            { productId: result.position.productId, symbol: result.position.symbol, size: result.position.size },
            input.now,
            null,
          ),
        );
      } else if (result.position == null || result.position.size === 0) {
        const flat = markConfirmedFlat(token, input.now);
        if (flat !== token) await writeManagementToken(dir, flat);
      }
    }
  }
  await writeAudit("live-pass", {
    ...result,
    marketDataOk: marketOk,
    marketError,
  });
}
