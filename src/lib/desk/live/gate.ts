export const ARM_PHRASE = "ARM LIVE TRIAL";
export const KILL_PHRASE = "KILL LIVE";
export const PAPER_PHRASE = "RETURN TO PAPER";
export const UNLOCK_VALUE = "I_UNDERSTAND_LIVE_RISK";
export const TRIAL_MS = 60 * 60 * 1000;
export const TRIAL_EXPIRED_ALERT =
  "TRIAL EXPIRED. No new entry was sent. An open position is still managed.";

export type TrialRow = {
  id: string;
  armedAt: number;
  expiresAt: number;
  killedAt: number | null;
  releasedAt: number | null;
  armedAvailableInr: number;
  armedTotalInr: number | null;
};

export type TrialAssessment = {
  mode: "PAPER" | "LIVE";
  entriesAllowed: boolean;
  paperFill: boolean;
  manageExchange: boolean;
  reasons: string[];
};

/**
 * Live entries require the unlock env, an unexpired trial, and no kill.
 * Expiry stops new entries only. It does not close a position and it does not fall back to paper.
 */
export function assessTrial(input: {
  unlock: string | undefined;
  trial: TrialRow | null;
  now: number;
  killed: boolean;
}): TrialAssessment {
  const reasons: string[] = [];
  if (input.unlock !== UNLOCK_VALUE) {
    reasons.push("DESK_LIVE_UNLOCK is not set. Live orders stay off.");
  }
  if (!input.trial || input.trial.releasedAt != null) {
    return {
      mode: "PAPER",
      entriesAllowed: false,
      paperFill: true,
      manageExchange: false,
      reasons: reasons.length > 0 ? reasons : ["Paper mode. No live trial is armed."],
    };
  }
  if (input.killed || input.trial.killedAt != null) {
    reasons.push("Kill switch is on. New entries are blocked.");
    return {
      mode: "LIVE",
      entriesAllowed: false,
      paperFill: false,
      manageExchange: true,
      reasons,
    };
  }
  if (input.now >= input.trial.expiresAt) {
    reasons.push("One-hour trial has expired. New entries are off. The open position is still managed.");
    return {
      mode: "LIVE",
      entriesAllowed: false,
      paperFill: false,
      manageExchange: true,
      reasons,
    };
  }
  if (input.unlock !== UNLOCK_VALUE) {
    return { mode: "LIVE", entriesAllowed: false, paperFill: false, manageExchange: true, reasons };
  }
  return { mode: "LIVE", entriesAllowed: true, paperFill: false, manageExchange: true, reasons: [] };
}

/** Display phase only. Does not change expiry, kill, or release behaviour. */
export function trialPhase(trial: TrialRow | null, now: number): "none" | "armed" | "killed" | "expired" | "released" {
  if (!trial) return "none";
  if (trial.releasedAt != null) return "released";
  if (trial.killedAt != null) return "killed";
  if (now >= trial.expiresAt) return "expired";
  return "armed";
}
