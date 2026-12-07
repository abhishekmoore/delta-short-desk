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

export function markPosition(position: PaperPosition, mark: number): PaperPosition {
  if (position.state !== "OPEN") return position;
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

function feeOn(notional: number, feeBps: number): number {
  return notional * (feeBps / 10_000);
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
}): { account: Account; position: PaperPosition } {
  const entry = input.quote.bid > 0 ? input.quote.bid : input.quote.mark;
  const notional = input.qty * input.quote.contractValue * entry;
  const margin = notional / input.leverage;
  const fee = feeOn(notional, input.feeBps);
  const position: PaperPosition = {
    id: input.id,
    symbol: input.quote.symbol,
    side: "SHORT",
    state: "OPEN",
    qty: input.qty,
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
    fees: fee,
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
    cash: input.account.cash - margin - fee,
    feesPaid: input.account.feesPaid + fee,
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
  feeBps: number,
  full: boolean,
): { position: PaperPosition; account: Account; pnl: number; fee: number } {
  const gross = (position.entryPrice - exit) * qty * position.contractValue;
  const notional = qty * position.contractValue * exit;
  const fee = feeOn(notional, feeBps);
  const released = position.margin * (qty / position.qty);
  const entryFeeShare = position.fees * (qty / position.qty);
  const realized = gross - entryFeeShare - fee;
  const nextQty = position.qty - qty;
  const closed = full || nextQty <= 0;
  const next: PaperPosition = {
    ...position,
    qty: closed ? position.qty : nextQty,
    margin: closed ? 0 : position.margin - released,
    fees: position.fees + fee,
    realizedPnl: position.realizedPnl + realized,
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
    cash: account.cash + released + gross - fee,
    realizedPnl: account.realizedPnl + realized,
    feesPaid: account.feesPaid + fee,
  };
  return { position: next, account: nextAccount, pnl: realized, fee };
}

/**
 * Workflow A. Marks every open short and fires protective stops / targets.
 * Missing quotes are left untouched — a bad tape must not invent an exit.
 */
export function managePositions(
  positions: PaperPosition[],
  account: Account,
  quotes: Map<string, Quote>,
  now: number,
  feeBps: number,
): { positions: PaperPosition[]; account: Account; events: ManagementEvent[]; warnings: string[] } {
  const events: ManagementEvent[] = [];
  const warnings: string[] = [];
  let nextAccount = account;
  const next: PaperPosition[] = [];

  for (const position of positions) {
    if (position.state !== "OPEN") {
      next.push(position);
      continue;
    }
    const quote = quotes.get(position.symbol);
    if (!quote) {
      warnings.push(`No fresh quote for open short ${position.symbol}. Stop not evaluated.`);
      next.push(position);
      continue;
    }
    let live = markPosition(position, quote.mark);
    const cover = quote.ask > 0 ? quote.ask : quote.mark;

    if (cover >= live.stopPrice) {
      const exit = Math.max(live.stopPrice, cover);
      const closed = closeQty(live, nextAccount, live.qty, exit, "stop", now, feeBps, true);
      nextAccount = closed.account;
      next.push(closed.position);
      events.push({
        positionId: live.id,
        symbol: live.symbol,
        kind: "STOP",
        detail: `Paper stop covered ${live.qty} at ${exit}.`,
        pnl: closed.pnl,
      });
      continue;
    }

    if (!live.tp1Done && cover <= live.tp1) {
      const partial = live.qty >= 2;
      const qty = partial ? Math.floor(live.qty / 2) : live.qty;
      const exit = Math.min(live.tp1, cover);
      const closed = closeQty(live, nextAccount, qty, exit, "tp1", now, feeBps, !partial);
      nextAccount = closed.account;
      live = closed.position;
      events.push({
        positionId: position.id,
        symbol: position.symbol,
        kind: "TP1",
        detail: partial ? `Covered ${qty} at first target. Stop moved to entry.` : `Covered the full short at the first target.`,
        pnl: closed.pnl,
      });
      if (live.state === "CLOSED") {
        next.push(live);
        continue;
      }
    }

    if (live.state === "OPEN" && cover <= live.tp2) {
      const exit = Math.min(live.tp2, cover);
      const closed = closeQty(live, nextAccount, live.qty, exit, "tp2", now, feeBps, true);
      nextAccount = closed.account;
      next.push(closed.position);
      events.push({
        positionId: position.id,
        symbol: position.symbol,
        kind: "TP2",
        detail: `Covered the remaining short at the second target.`,
        pnl: closed.pnl,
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
    });
  }

  const equity = equityOf(nextAccount, next);
  if (equity > nextAccount.peakEquity) nextAccount = { ...nextAccount, peakEquity: equity };
  return { positions: next, account: nextAccount, events, warnings };
}
