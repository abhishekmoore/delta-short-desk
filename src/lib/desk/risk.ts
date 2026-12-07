import type {
  Account,
  DeskConfig,
  PaperPosition,
  RiskDecision,
  TradeProposal,
} from "./types.ts";

export function openPositions(positions: PaperPosition[]): PaperPosition[] {
  return positions.filter((p) => p.state === "OPEN");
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
  const stopDist = proposal.stop - entry;
  let qty = proposal.qty;
  let leverage = proposal.leverage ?? 1;
  let reduced = false;
  const room = equity * config.maxMarginUtil - marginUsed(positions);
  if (!(room > 0)) {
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
  const maxNotional = room * config.maxLeverage;
  const maxQty = Math.floor(maxNotional / (cv * entry));
  if (maxQty < 1) {
    return {
      outcome: "REJECT",
      reasons: ["Remaining margin cannot fund one contract."],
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
  let notional = qty * cv * entry;
  leverage = 1;
  while (notional / leverage > room && leverage < config.maxLeverage) leverage += 1;
  if (notional / leverage > room) {
    qty = Math.max(1, Math.floor((room * config.maxLeverage) / (cv * entry)));
    notional = qty * cv * entry;
    leverage = config.maxLeverage;
    reduced = true;
    reasons.push("Leverage cap forced a smaller contract count.");
  }
  const planned = stopDist * qty * cv;
  const maxLoss = equity * config.maxRiskFrac;
  if (planned > maxLoss) {
    const capped = Math.floor(maxLoss / (stopDist * cv));
    if (capped < 1) {
      return {
        outcome: "REJECT",
        reasons: ["One contract would risk more than the dynamic loss cap."],
        approvedQty: null,
        approvedLeverage: null,
        approvedMargin: null,
        approvedPlannedLoss: null,
        queue: false,
      };
    }
    qty = capped;
    notional = qty * cv * entry;
    reduced = true;
    reasons.push(`Contracts reduced to ${qty} to respect the loss cap.`);
  }
  const margin = notional / leverage;
  const plannedLoss = (proposal.stop - entry) * qty * cv;
  reasons.push(
    reduced
      ? "Approved with a smaller size than Agent 6 first asked for."
      : "Approved at the proposed size. Paper fill only.",
  );
  return {
    outcome: reduced ? "APPROVE_WITH_REDUCED_SIZE" : "APPROVE",
    reasons,
    approvedQty: qty,
    approvedLeverage: leverage,
    approvedMargin: margin,
    approvedPlannedLoss: plannedLoss,
    queue: false,
  };
}
