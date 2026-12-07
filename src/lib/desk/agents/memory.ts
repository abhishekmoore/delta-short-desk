import type { MemoryNote, PaperPosition, TokenProfile } from "../types.ts";

export function emptyProfile(symbol: string): TokenProfile {
  return {
    symbol,
    evaluations: 0,
    selections: 0,
    rejections: 0,
    shortsOpened: 0,
    shortsClosed: 0,
    wins: 0,
    losses: 0,
    failedFollowthroughs: 0,
    squeezeLike: 0,
    partialCloses: 0,
    feesPaid: 0,
    slippagePaid: 0,
    realizedPnl: 0,
    notes: [],
  };
}

export function getProfile(map: Map<string, TokenProfile>, symbol: string): TokenProfile {
  const existing = map.get(symbol);
  if (existing) return existing;
  const created = emptyProfile(symbol);
  map.set(symbol, created);
  return created;
}

function pushNote(profile: TokenProfile, note: MemoryNote): void {
  profile.notes = [...profile.notes, note].slice(-12);
}

/** Notes are appended only from events this desk actually recorded. */
export function rememberEvaluation(
  map: Map<string, TokenProfile>,
  symbol: string,
  at: string,
  change24h: number,
  spreadBps: number,
): void {
  const profile = getProfile(map, symbol);
  profile.evaluations += 1;
  pushNote(profile, {
    at,
    kind: "evaluated",
    detail: "Presented as a discovery candidate.",
    change24h,
    spreadBps,
  });
}

export function rememberSelection(map: Map<string, TokenProfile>, symbol: string, at: string, detail: string): void {
  const profile = getProfile(map, symbol);
  profile.selections += 1;
  pushNote(profile, { at, kind: "selected", detail, change24h: null, spreadBps: null });
}

export function rememberRejection(
  map: Map<string, TokenProfile>,
  symbol: string,
  at: string,
  detail: string,
  change24h: number | null,
  spreadBps: number | null,
): void {
  const profile = getProfile(map, symbol);
  profile.rejections += 1;
  pushNote(profile, { at, kind: "rejected", detail, change24h, spreadBps });
}

export function rememberOpen(map: Map<string, TokenProfile>, symbol: string): void {
  getProfile(map, symbol).shortsOpened += 1;
}

/** A partial cover is recorded, but the short is not closed until it is flat. */
export function rememberPartial(
  map: Map<string, TokenProfile>,
  position: PaperPosition,
  at: string,
  qty: number,
  pnl: number,
  fee: number,
  slippage: number,
): void {
  const profile = getProfile(map, position.symbol);
  profile.partialCloses += 1;
  pushNote(profile, {
    at,
    kind: "partial_close",
    detail: `Covered ${qty} of ${position.symbol} at ${position.exitPrice}. Slice realised $${pnl.toFixed(2)}. Fee $${fee.toFixed(2)}. Slippage $${slippage.toFixed(2)}. Planned all-in risk $${position.plannedLoss.toFixed(2)}.`,
    change24h: null,
    spreadBps: null,
  });
}

/**
 * Close memory uses only the position's recorded prices and excursions.
 * Planned risk is the all-in figure stored on the position.
 */
export function rememberClose(map: Map<string, TokenProfile>, position: PaperPosition, at: string): void {
  const profile = getProfile(map, symbolOf(position));
  profile.shortsClosed += 1;
  profile.feesPaid = Number((profile.feesPaid + position.fees).toFixed(4));
  profile.slippagePaid = Number((profile.slippagePaid + position.slippagePaid).toFixed(4));
  profile.realizedPnl = Number((profile.realizedPnl + position.realizedPnl).toFixed(4));
  if (position.realizedPnl > 0) profile.wins += 1;
  else if (position.realizedPnl < 0) profile.losses += 1;

  const riskUsd = Math.max(position.plannedLoss, 1);
  const stopExit = position.exitReason === "stop";
  const noFollow = position.mfeUsd < riskUsd * 0.2;
  const costLine = `Planned all-in $${position.plannedLoss.toFixed(2)}. Realised $${position.realizedPnl.toFixed(2)}. Fees $${position.fees.toFixed(2)}. Slippage $${position.slippagePaid.toFixed(2)}. MFE $${position.mfeUsd.toFixed(2)}. MAE $${position.maeUsd.toFixed(2)}.`;
  if (stopExit && noFollow && position.maeUsd >= riskUsd * 0.9) {
    profile.squeezeLike += 1;
    pushNote(profile, {
      at,
      kind: "squeeze_like",
      detail: `Stop filled at ${position.exitPrice}. ${costLine} The short never worked before the stop.`,
      change24h: null,
      spreadBps: null,
    });
    profile.failedFollowthroughs += 1;
  } else if (stopExit && noFollow) {
    profile.failedFollowthroughs += 1;
    pushNote(profile, {
      at,
      kind: "stopped_without_followthrough",
      detail: `Stopped with favourable excursion only $${position.mfeUsd.toFixed(2)}. ${costLine}`,
      change24h: null,
      spreadBps: null,
    });
  } else if (stopExit) {
    pushNote(profile, {
      at,
      kind: "stopped_out",
      detail: `Stopped at ${position.exitPrice}. ${costLine}`,
      change24h: null,
      spreadBps: null,
    });
  } else if (position.exitReason === "tp1" || position.exitReason === "tp2") {
    pushNote(profile, {
      at,
      kind: "target_paid",
      detail: `Target exit ${position.exitReason} at ${position.exitPrice}. ${costLine}`,
      change24h: null,
      spreadBps: null,
    });
  }
}

function symbolOf(position: PaperPosition): string {
  return position.symbol;
}

export function profilesFrom(list: TokenProfile[]): Map<string, TokenProfile> {
  const map = new Map<string, TokenProfile>();
  for (const profile of list) {
    map.set(profile.symbol, {
      ...profile,
      partialCloses: profile.partialCloses ?? 0,
      feesPaid: profile.feesPaid ?? 0,
      slippagePaid: profile.slippagePaid ?? 0,
      notes: profile.notes.slice(-12),
    });
  }
  return map;
}

export function listProfiles(map: Map<string, TokenProfile>): TokenProfile[] {
  return [...map.values()].sort((a, b) => b.evaluations - a.evaluations || a.symbol.localeCompare(b.symbol));
}
