import { allInCost, qtyForBudget } from "./costs.ts";
import type {
  Account,
  DeskConfig,
  PaperPosition,
  RiskDecision,
  TradeProposal,
} from "./types.ts";

export function openPositions(positions: PaperPosition[]): PaperPosition[] {
  return positions.filter((p) => p.state === "OPEN" || p.state === "UNVERIFIED");
}

export function marginUsed(positions: PaperPosition[]): number {
  return openPositions(positions).reduce((sum, p) => sum + p.margin, 0);
}

export function unrealizedOf(positions: PaperPosition[]): number {
  return openPositions(positions).reduce((sum, p) => sum + p.unrealizedPnl, 0);
}

export function equityOf(account: Account, positions: PaperPosition[]): number {
  return account.cash + marginUsed(positions) + unrealizedOf(positions);
}

/**
 * Independent veto. Agent 6 cannot open, resize, or override this outcome.
 * Live orders are impossible: this module never returns an exchange instruction.
 */
export function evaluateRisk(
  proposal: TradeProposal,
  account: Account,
  positions: PaperPosition[],
  equity: number,
  config: DeskConfig,
): RiskDecision {
  const reasons: string[] = [];
  if (config.liveTradingEnabled !== false) {
    return {
      outcome: "HALT_TRADING",
      reasons: ["Live trading flag is not locked off."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (account.halted) {
    return {
      outcome: "HALT_TRADING",
      reasons: [account.haltReason ?? "Trading is halted."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  const dd = account.peakEquity > 0 ? (account.peakEquity - equity) / account.peakEquity : 0;
  if (dd >= config.haltDrawdown) {
    return {
      outcome: "HALT_TRADING",
      reasons: [`Drawdown ${(dd * 100).toFixed(1)}% reached the halt threshold.`],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (proposal.action === "WAIT") {
    return {
      outcome: "WAIT",
      reasons: proposal.reasons,
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (proposal.action === "REJECT" || proposal.entry == null || proposal.stop == null || proposal.qty == null) {
    return {
      outcome: "REJECT",
      reasons: proposal.reasons.length ? proposal.reasons : ["No actionable short proposal."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (proposal.stop <= proposal.entry) {
    reasons.push("Short stop must sit above entry.");
  }
  const opens = openPositions(positions);
  if (proposal.symbol && opens.some((p) => p.symbol === proposal.symbol)) {
    reasons.push(`A paper short in ${proposal.symbol} is already open.`);
  }
  if (reasons.length) {
    return {
      outcome: "REJECT",
      reasons,
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (opens.length >= config.maxPositions) {
    return {
      outcome: "WAIT",
      reasons: [`Position capacity is ${opens.length}/${config.maxPositions}. Queue the idea.`],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: true,
    };
  }

  const cv = proposal.contractValue ?? 0;
  const entry = proposal.entry;
  const stop = proposal.stop;
  const tradeFeeBps = proposal.feeBps ?? config.feeBps;
  const slipBps = proposal.slippageBps ?? config.slippageBps;
  const exchangeCap =
    proposal.maxExchangeLeverage != null && proposal.maxExchangeLeverage > 0
      ? proposal.maxExchangeLeverage
      : config.maxLeverage;
  const levCap = Math.min(config.maxLeverage, Math.max(1, Math.floor(exchangeCap)));
  let qty = proposal.qty;
  let leverage = 1;
  let reduced = false;
  const room = equity * config.maxMarginUtil - marginUsed(positions);
  if (!(room > 0) || !(cv > 0) || !(entry > 0)) {
    return {
      outcome: "WAIT",
      reasons: ["Margin utilisation is already at the cap."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: true,
    };
  }
  const limit = proposal.positionSizeLimit;
  const maxNotional = room * levCap;
  let maxQty = Math.floor(maxNotional / (cv * entry));
  if (limit != null) maxQty = Math.min(maxQty, Math.floor(limit));
  const minQty = proposal.qty != null ? 1 : 1;
  if (maxQty < minQty) {
    return {
      outcome: "REJECT",
      reasons: ["Remaining margin cannot fund one contract inside the exchange leverage cap."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (qty > maxQty) {
    qty = maxQty;
    reduced = true;
    reasons.push(`Size cut from ${proposal.qty} to ${qty} so margin stays inside the book cap.`);
  }
  const tradeBudget = equity * config.maxRiskFrac;
  const tradeQty = qtyForBudget({
    entry,
    stop,
    contractValue: cv,
    feeBps: tradeFeeBps,
    slippageBps: slipBps,
    budget: tradeBudget,
  });
  if (tradeQty < 1) {
    return {
      outcome: "REJECT",
      reasons: ["One contract would risk more than the all-in loss cap, including fees and slippage."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  if (qty > tradeQty) {
    qty = tradeQty;
    reduced = true;
    reasons.push(`Contracts reduced to ${qty} so all-in loss stays inside the trade cap.`);
  }
  const openRisk = openPositions(positions).reduce((sum, p) => sum + Math.max(0, p.plannedLoss), 0);
  const portfolioRoom = equity * config.maxPortfolioRiskFrac - openRisk;
  if (!(portfolioRoom > 0)) {
    return {
      outcome: "WAIT",
      reasons: [`Open planned loss already uses the portfolio ceiling (${(config.maxPortfolioRiskFrac * 100).toFixed(2)}%).`],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: true,
    };
  }
  const portfolioQty = qtyForBudget({
    entry,
    stop,
    contractValue: cv,
    feeBps: tradeFeeBps,
    slippageBps: slipBps,
    budget: portfolioRoom,
  });
  if (portfolioQty < 1) {
    return {
      outcome: "WAIT",
      reasons: ["Adding one contract would push aggregate planned loss through the portfolio ceiling."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: true,
    };
  }
  if (qty > portfolioQty) {
    qty = portfolioQty;
    reduced = true;
    reasons.push(`Size cut to ${qty} so combined open planned loss stays inside the portfolio ceiling.`);
  }
  const minOrder = proposal.minOrderSize ?? 1;
  if (qty < minOrder) {
    return {
      outcome: "REJECT",
      reasons: [`Size ${qty} is below the contract minimum of ${minOrder}.`],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  let notional = qty * cv * entry;
  leverage = 1;
  while (notional / leverage > room && leverage < levCap) leverage += 1;
  if (notional / leverage > room) {
    qty = Math.max(0, Math.floor((room * levCap) / (cv * entry)));
    if (limit != null) qty = Math.min(qty, Math.floor(limit));
    if (qty < 1) {
      return {
        outcome: "REJECT",
        reasons: ["Leverage cap cannot fund one contract."],
        approvedQty: null,
        approvedLeverage: null,
        approvedMargin: null,
        approvedPlannedLoss: null,
        queue: false,
      };
    }
    notional = qty * cv * entry;
    leverage = levCap;
    reduced = true;
    reasons.push("Leverage cap forced a smaller contract count.");
  }
  const cost = allInCost({
    entry,
    stop,
    qty,
    contractValue: cv,
    feeBps: tradeFeeBps,
    slippageBps: slipBps,
  });
  if (cost.plannedLoss > tradeBudget + 1e-6 || openRisk + cost.plannedLoss > equity * config.maxPortfolioRiskFrac + 1e-6) {
    return {
      outcome: "REJECT",
      reasons: ["All-in planned loss does not fit the trade or portfolio ceiling."],
      approvedQty: null,
      approvedLeverage: null,
      approvedMargin: null,
      approvedPlannedLoss: null,
      queue: false,
    };
  }
  const margin = notional / leverage;
  reasons.push(
    reduced
      ? `Approved with a smaller size. All-in planned loss ${cost.plannedLoss.toFixed(2)} includes fees and slippage.`
      : `Approved at the proposed size. All-in planned loss ${cost.plannedLoss.toFixed(2)}. Paper fill only.`,
  );
  return {
    outcome: reduced ? "APPROVE_WITH_REDUCED_SIZE" : "APPROVE",
    reasons,
    approvedQty: qty,
    approvedLeverage: leverage,
    approvedMargin: margin,
    approvedPlannedLoss: cost.plannedLoss,
    queue: false,
  };
}
