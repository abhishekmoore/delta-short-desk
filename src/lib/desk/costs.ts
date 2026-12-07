/**
 * One planned-loss figure for Agent 6, the risk engine, the paper book, and Agent 7.
 * Price risk is entry-to-stop. Fees are charged on entry notional and on the
 * stop notional (the cover is at least that expensive for a short). Slippage is
 * a configurable assumption in bps per side, debited in cash, not a second guess
 * at the bid/ask. Bid/ask fills are separate and already cross the spread.
 */

export type CostBreakdown = {
  priceRisk: number;
  entryFee: number;
  exitFee: number;
  entrySlippage: number;
  exitSlippage: number;
  slippageUsd: number;
  plannedLoss: number;
};

export function bpsOf(notional: number, bps: number): number {
  if (!(notional > 0) || !(bps > 0)) return 0;
  return notional * (bps / 10_000);
}

export function allInCost(input: {
  entry: number;
  stop: number;
  qty: number;
  contractValue: number;
  feeBps: number;
  slippageBps: number;
}): CostBreakdown {
  const qty = input.qty;
  const cv = input.contractValue;
  const distance = Math.abs(input.stop - input.entry);
  const priceRisk = distance * qty * cv;
  const entryNotional = qty * cv * input.entry;
  const exitNotional = qty * cv * input.stop;
  const entryFee = bpsOf(entryNotional, input.feeBps);
  const exitFee = bpsOf(exitNotional, input.feeBps);
  const entrySlippage = bpsOf(entryNotional, input.slippageBps);
  const exitSlippage = bpsOf(exitNotional, input.slippageBps);
  const slippageUsd = entrySlippage + exitSlippage;
  return {
    priceRisk,
    entryFee,
    exitFee,
    entrySlippage,
    exitSlippage,
    slippageUsd,
    plannedLoss: priceRisk + entryFee + exitFee + slippageUsd,
  };
}

/** Largest whole-contract size whose all-in loss fits the budget. */
export function qtyForBudget(
  input: Omit<Parameters<typeof allInCost>[0], "qty"> & { budget: number },
): number {
  const one = allInCost({ ...input, qty: 1 });
  if (!(one.plannedLoss > 0) || !(input.budget > 0)) return 0;
  return Math.floor(input.budget / one.plannedLoss);
}
