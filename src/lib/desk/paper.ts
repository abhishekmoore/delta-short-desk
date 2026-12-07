import { bpsOf } from "./costs.ts";
import { equityOf } from "./risk.ts";
import type { Account, ManagementEvent, PaperPosition, Quote } from "./types.ts";

export function freshAccount(equity: number): Account {
  return {
    cash: equity,
    realizedPnl: 0,
    peakEquity: equity,
    halted: false,
    haltReason: null,
    feesPaid: 0,
  };
}

export function isOpen(position: PaperPosition): boolean {
  return position.state === "OPEN" || position.state === "UNVERIFIED";
}

export function markPosition(position: PaperPosition, mark: number): PaperPosition {
  if (!isOpen(position)) return position;
  const unrealized = (position.entryPrice - mark) * position.qty * position.contractValue;
  const favourable = Math.max(0, unrealized);
  const adverse = Math.max(0, -unrealized);
  return {
    ...position,
    markPrice: mark,
    unrealizedPnl: unrealized,
    mfeUsd: Math.max(position.mfeUsd, favourable),
    maeUsd: Math.max(position.maeUsd, adverse),
  };
}

export function openShort(input: {
  id: string;
  quote: Quote;
  qty: number;
  leverage: number;
  stop: number;
  tp1: number;
  tp2: number;
  plannedLoss: number;
  account: Account;
  now: number;
  feeBps: number;
  slippageBps?: number;
}): { account: Account; position: PaperPosition } {
  const slipBps = input.slippageBps ?? 0;
  const entry = input.quote.bid > 0 ? input.quote.bid : input.quote.mark;
  const notional = input.qty * input.quote.contractValue * entry;
  const margin = notional / input.leverage;
  const entryFee = bpsOf(notional, input.feeBps);
  const entrySlip = bpsOf(notional, slipBps);
  const position: PaperPosition = {
    id: input.id,
    symbol: input.quote.symbol,
    side: "SHORT",
    state: "OPEN",
    qty: input.qty,
    originalQty: input.qty,
    partialCloses: 0,
    leverage: input.leverage,
    entryPrice: entry,
    stopPrice: input.stop,
    tp1: input.tp1,
    tp2: input.tp2,
    tp1Done: false,
    margin,
    plannedLoss: input.plannedLoss,
    openedAt: new Date(input.now).toISOString(),
    closedAt: null,
    exitPrice: null,
    exitReason: null,
    realizedPnl: 0,
    fees: entryFee,
    entryFeesRemaining: entryFee,
    entrySlipRemaining: entrySlip,
    slippagePaid: entrySlip,
    slippageBps: slipBps,
    feeBps: input.feeBps,
    mfeUsd: 0,
    maeUsd: 0,
    markPrice: input.quote.mark,
    unrealizedPnl: (entry - input.quote.mark) * input.qty * input.quote.contractValue,
    contractValue: input.quote.contractValue,
    source: "paper",
    exchangeConfirmed: false,
  };
  const account: Account = {
    ...input.account,
    cash: input.account.cash - margin - entryFee - entrySlip,
    feesPaid: input.account.feesPaid + entryFee,
  };
  return { account, position };
}

function closeQty(
  position: PaperPosition,
  account: Account,
  qty: number,
  exit: number,
  reason: string,
  now: number,
  full: boolean,
): { position: PaperPosition; account: Account; pnl: number; fee: number; slippage: number } {
  const gross = (position.entryPrice - exit) * qty * position.contractValue;
  const notional = qty * position.contractValue * exit;
  const fee = bpsOf(notional, position.feeBps);
  const slip = bpsOf(notional, position.slippageBps);
  const released = position.margin * (qty / position.qty);
  const entryFeeShare = position.entryFeesRemaining * (qty / position.qty);
  const entrySlipShare = position.entrySlipRemaining * (qty / position.qty);
  const realized = gross - entryFeeShare - entrySlipShare - fee - slip;
  const nextQty = position.qty - qty;
  const closed = full || nextQty <= 0;
  const next: PaperPosition = {
    ...position,
    qty: closed ? position.qty : nextQty,
    margin: closed ? 0 : position.margin - released,
    fees: position.fees + fee,
    entryFeesRemaining: closed ? 0 : position.entryFeesRemaining - entryFeeShare,
    entrySlipRemaining: closed ? 0 : position.entrySlipRemaining - entrySlipShare,
    slippagePaid: position.slippagePaid + slip,
    realizedPnl: position.realizedPnl + realized,
    partialCloses: position.partialCloses + (closed ? 0 : 1),
    state: closed ? "CLOSED" : "OPEN",
    closedAt: closed ? new Date(now).toISOString() : null,
    exitPrice: exit,
    exitReason: reason,
    unrealizedPnl: closed ? 0 : position.unrealizedPnl,
    markPrice: exit,
    tp1Done: position.tp1Done || reason === "tp1",
    stopPrice: reason === "tp1" && !closed ? position.entryPrice : position.stopPrice,
  };
  const nextAccount: Account = {
    ...account,
    cash: account.cash + released + gross - fee - slip,
    realizedPnl: account.realizedPnl + realized,
    feesPaid: account.feesPaid + fee,
  };
  return { position: next, account: nextAccount, pnl: realized, fee, slippage: slip };
}

function unverified(position: PaperPosition, reason: string): { position: PaperPosition; event: ManagementEvent } {
  const next: PaperPosition = { ...position, state: "UNVERIFIED" };
  return {
    position: next,
    event: {
      positionId: position.id,
      symbol: position.symbol,
      kind: "UNVERIFIED",
      detail: reason,
      pnl: position.unrealizedPnl,
      qty: 0,
      fee: 0,
      slippage: 0,
    },
  };
}

/**
 * Workflow A. Marks every open short and fires protective stops / targets.
 * A missing quote becomes UNVERIFIED. No price is invented and no stop is filled.
 * A wide spread is still a usable quote: the cover is the ask, or the worse of stop and ask.
 */
export function managePositions(
  positions: PaperPosition[],
  account: Account,
  quotes: Map<string, Quote>,
  now: number,
): { positions: PaperPosition[]; account: Account; events: ManagementEvent[]; warnings: string[] } {
  const events: ManagementEvent[] = [];
  const warnings: string[] = [];
  let nextAccount = account;
  const next: PaperPosition[] = [];

  for (const position of positions) {
    if (!isOpen(position)) {
      next.push(position);
      continue;
    }
    const quote = quotes.get(position.symbol);
    if (!quote || !(quote.mark > 0)) {
      const reason = `No fresh quote for open short ${position.symbol}. Stop not evaluated.`;
      warnings.push(reason);
      const held = unverified(position, reason);
      next.push(held.position);
      events.push(held.event);
      continue;
    }
    let live = markPosition({ ...position, state: "OPEN" }, quote.mark);
    const cover = quote.ask > 0 ? quote.ask : quote.mark;

    if (cover >= live.stopPrice) {
      const exit = Math.max(live.stopPrice, cover);
      const closed = closeQty(live, nextAccount, live.qty, exit, "stop", now, true);
      nextAccount = closed.account;
      next.push(closed.position);
      events.push({
        positionId: live.id,
        symbol: live.symbol,
        kind: "STOP",
        detail: `Paper stop covered ${live.qty} at ${exit}. Gap versus stop is included.`,
        pnl: closed.pnl,
        qty: live.qty,
        fee: closed.fee,
        slippage: closed.slippage,
      });
      continue;
    }

    if (!live.tp1Done && cover <= live.tp1) {
      const partial = live.qty >= 2;
      const qty = partial ? Math.floor(live.qty / 2) : live.qty;
      const exit = Math.min(live.tp1, cover);
      const closed = closeQty(live, nextAccount, qty, exit, "tp1", now, !partial);
      nextAccount = closed.account;
      live = closed.position;
      events.push({
        positionId: position.id,
        symbol: position.symbol,
        kind: "TP1",
        detail: partial ? `Covered ${qty} at first target. Stop moved to entry.` : `Covered the full short at the first target.`,
        pnl: closed.pnl,
        qty,
        fee: closed.fee,
        slippage: closed.slippage,
      });
      if (live.state === "CLOSED") {
        next.push(live);
        continue;
      }
    }

    if (live.state === "OPEN" && cover <= live.tp2) {
      const qty = live.qty;
      const exit = Math.min(live.tp2, cover);
      const closed = closeQty(live, nextAccount, qty, exit, "tp2", now, true);
      nextAccount = closed.account;
      next.push(closed.position);
      events.push({
        positionId: position.id,
        symbol: position.symbol,
        kind: "TP2",
        detail: `Covered the remaining short at the second target.`,
        pnl: closed.pnl,
        qty,
        fee: closed.fee,
        slippage: closed.slippage,
      });
      continue;
    }

    next.push(live);
    events.push({
      positionId: live.id,
      symbol: live.symbol,
      kind: "MARK",
      detail: `Mark ${quote.mark}. Unrealised ${live.unrealizedPnl.toFixed(2)}.`,
      pnl: live.unrealizedPnl,
      qty: 0,
      fee: 0,
      slippage: 0,
    });
  }

  const equity = equityOf(nextAccount, next);
  if (equity > nextAccount.peakEquity) nextAccount = { ...nextAccount, peakEquity: equity };
  return { positions: next, account: nextAccount, events, warnings };
}
