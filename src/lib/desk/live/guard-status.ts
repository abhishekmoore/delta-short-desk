export type LossGuardState = "active" | "unavailable" | "unknown";

let state: LossGuardState = "unknown";

export function noteLossGuard(next: Exclude<LossGuardState, "unknown">): void {
  state = next;
}

export function readLossGuard(): LossGuardState {
  return state;
}
