import { useEffect, useState, type ReactNode } from "react";
import { armLiveTrial, clearDeskHalt, killLiveTrial, readDeskState, readLiveAccount, readLivePanel, returnToPaper, runDeskCycle } from "@/lib/desk/server";
import type { LivePanel } from "@/lib/desk/live/control";
import type { ProbeReport } from "@/lib/desk/live/probe";
import type { DeskView, PaperPosition } from "@/lib/desk/types";

function inr(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
}

function clock(seconds: number | null | undefined): string {
  if (seconds == null) return "—";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

function usdPx(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return px(n);
}

function money(n: number): string {
  return n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 });
}

function px(n: number): string {
  const abs = Math.abs(n);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : 6;
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function signed(n: number, digits = 2): string {
  const body = Math.abs(n).toFixed(digits);
  if (n > 0) return `+${body}`;
  if (n < 0) return `-${body}`;
  return body;
}

function tone(n: number): string {
  if (n > 0) return "text-gain";
  if (n < 0) return "text-short";
  return "text-muted";
}

export function DeskDashboard({
  initial,
  adminRequired = false,
}: {
  initial: DeskView;
  adminRequired?: boolean;
}) {
  const [view, setView] = useState(initial);
  const [live, setLive] = useState<LivePanel | null>(null);
  const [confirm, setConfirm] = useState("");
  const [pending, setPending] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [accountNote, setAccountNote] = useState<string | null>(null);
  const [accountProbe, setAccountProbe] = useState<ProbeReport | null>(null);

  useEffect(() => {
    let stop = false;
    const refresh = async () => {
      try {
        const next = await readDeskState();
        const panel = await readLivePanel();
        if (!stop) {
          setView(next);
          setLive(panel);
        }
      } catch (error) {
        if (!stop) {
          if (error instanceof Error && error.message === "Unauthorized") {
            window.location.assign("/login");
            return;
          }
          setLocalError(error instanceof Error ? error.message : "Desk read failed");
        }
      }
    };
    const id = window.setInterval(() => void refresh(), 15_000);
    void refresh();
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, []);

  useEffect(() => {
    let stop = false;
    const refreshAccount = async () => {
      try {
        const probe = await readLiveAccount();
        if (!stop) setAccountProbe(probe);
      } catch {
        if (!stop) setAccountProbe(null);
      }
    };
    void refreshAccount();
    const id = window.setInterval(() => void refreshAccount(), 60_000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, []);

  const sentiment = view.sentiment?.sentiment ?? "WAITING";

  return (
    <main className="mx-auto min-h-screen max-w-6xl px-4 py-5 pb-16 sm:px-6">
      <header className="flex flex-col gap-4 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-xs tracking-widest text-gold uppercase">Delta perpetuals · short only</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight">Shortline</h1>
          <p className="mt-1 max-w-xl text-sm text-muted">
            {live?.mode === "LIVE"
              ? "LIVE trial. One isolated short. Margin is 5% of available INR. USD contract value uses the fixed ₹85 rate. A fill is protected only after Delta shows the stop."
              : "Seven-agent analysis uses Delta's public market feed. Account balances and positions are read separately from your authenticated Delta India account. Live orders remain gated."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`rounded-full border px-3 py-2 font-mono text-xs ${live?.mode === "LIVE" ? "border-short bg-short text-white" : "border-line bg-surface text-gold"}`}
          >
            {live?.mode === "LIVE" ? "LIVE" : "PAPER"} · {live?.entriesAllowed ? "ENTRIES ON" : "LIVE OFF"}
          </span>
          <button
            type="button"
            className="min-h-11 rounded-full bg-gold px-4 text-sm font-medium text-bg disabled:opacity-60"
            disabled={pending}
            onClick={() => {
              setPending(true);
              void runDeskCycle()
                .then((next) => {
                  setView(next);
                  setLocalError(null);
                })
                .catch((error: unknown) =>
                  setLocalError(error instanceof Error ? error.message : "Cycle failed"),
                )
                .finally(() => setPending(false));
            }}
          >
            {pending ? "Reading Delta…" : "Run one cycle"}
          </button>
          <span className="rounded-full border border-line px-3 py-2 text-sm text-muted">
            Worker {view.health.worker?.cycleStatus ?? "starting"}
          </span>
          {adminRequired ? (
            <button
              type="button"
              className="min-h-11 rounded-full border border-line px-4 text-sm text-muted"
              onClick={() => {
                void fetch("/api/auth/sign-out", {
                  method: "POST",
                  credentials: "include",
                  headers: { "content-type": "application/json" },
                  body: "{}",
                }).finally(() => {
                  window.location.assign("/login");
                });
              }}
            >
              Sign out
            </button>
          ) : null}
        </div>
      </header>

      {localError || view.error ? (
        <p className="mt-4 rounded-desk border border-short/40 bg-surface px-4 py-3 text-sm text-short">
          {localError || view.error}
        </p>
      ) : null}

      {live?.manualIntervention ||
      live?.databaseUnavailable ||
      live?.observeOnly ||
      live?.authorityRevoked ||
      live?.auditUnsaved ||
      live?.lastStatus === "unprotected" ||
      live?.lastStatus === "stale" ||
      live?.lastStatus === "kill-latched" ||
      live?.alert ? (
        <p className="mt-4 rounded-desk border border-short bg-short px-4 py-3 text-sm text-white">
          {live?.databaseUnavailable ? "Database unavailable. New entries are disabled. " : ""}
          {live?.observeOnly ? "Observe only. No management order was sent. " : ""}
          {live?.authorityRevoked ? "Management authority revoked. " : ""}
          {live?.auditUnsaved ? "Audit was not saved. " : ""}
          {live?.manualIntervention ? "Manual intervention required. " : ""}
          {live?.alert ?? "UNPROTECTED: the exchange still shows an open short."}
        </p>
      ) : null}

      <section className="mt-4 rounded-desk border border-line bg-surface p-4">
        <h2 className="text-sm font-medium">{live?.mode === "LIVE" ? "Live trial" : "Paper mode"}</h2>
        <p className="mt-1 text-sm text-muted">
          {live?.mode === "LIVE"
            ? `Countdown ${clock(live.secondsLeft)}. New entries stop at expiry. An open short is not force-closed by the timer.`
            : "Arming only reads the account. It does not place an order and it does not change margin mode. One process, npm run dev, is the cycle executor."}
        </p>
        <div className="mt-3 grid gap-2 text-sm sm:grid-cols-4">
          <Stat label="Delta available" value={inr(accountProbe?.walletAvailableInr)} hint={accountProbe?.walletUnitNote ?? "Authenticated futures wallet · live read"} />
          <Stat label="Delta wallet total" value={inr(accountProbe?.walletTotalInr)} hint="Exchange wallet balance; not paper equity" />
          <Stat label="Available at last trial pass" value={inr(live?.walletAvailableInr)} hint="Captured from authenticated live execution read" />
          <Stat label="Margin" value={inr(live?.marginInr)} hint="Locked collateral, not the loss" />
          <Stat label="Planned loss" value={inr(live?.plannedLossInr)} hint="Stop gap plus fees and funding" />
          <Stat label="Notional" value={inr(live?.notionalInr)} hint={live?.leverage ? `${live.leverage}x cap 2` : "Leverage"} />
          <Stat label="Countdown" value={clock(live?.secondsLeft)} hint={live?.expiresAt ?? "Not armed"} />
          <Stat label="Entry" value={usdPx(live?.entryUsd)} hint="Last confirmed pass" />
          <Stat label="Stop price" value={usdPx(live?.stopUsd)} hint={live?.stopConfirmed ? "Exchange confirmed" : "Not confirmed"} />
          <Stat label="Take profit" value={usdPx(live?.takeProfitUsd)} hint="Reduce-only" />
          <Stat
            label="Exchange"
            value={live?.positionStatus ?? "unconfirmed"}
            hint={
              live?.positionSymbol
                ? `${live.positionSymbol} remaining ${live.positionSize ?? "unconfirmed"}`
                : "Flat only after an exchange read"
            }
          />
          <Stat label="Stop" value={live?.stopConfirmed ? "confirmed" : "not confirmed"} hint="Pending or open reduce-only stop" />
          <Stat label="Latest" value={live?.lastStatus ?? "idle"} hint={live?.executionAt ?? "No execution yet"} />
          <Stat label="Error" value={live?.lastError ? "see hint" : "none"} hint={live?.lastError ?? "No exchange error"} />
          <Stat label="Fees" value={inr(live?.feesInr)} hint="Both sides, reserved" />
          <Stat label="Funding" value={inr(live?.fundingInr)} hint="Adverse funding reserved" />
          <Stat
            label="Open P&L"
            value={inr(live?.openPnlInr)}
            hint="Mark formula times the configured INR rate. API pnl fields unused."
            valueClass={tone(live?.openPnlInr ?? 0)}
          />
          <Stat
            label="Wallet loss"
            value={inr(live?.walletLossInr)}
            hint="Trading ledger plus open mark. Configured loss limit, not a guarantee. A gap, a rejected close, or an unreadable book can lose more."
            valueClass={tone(-(live?.walletLossInr ?? 0))}
          />
        </div>
        <form
          className="mt-3 flex flex-col gap-2 sm:flex-row"
          onSubmit={(event) => {
            event.preventDefault();
            setPending(true);
            const phrase = confirm;
            const action =
              phrase === "KILL LIVE" ? killLiveTrial : phrase === "RETURN TO PAPER" ? returnToPaper : armLiveTrial;
            void action({ data: { confirm: phrase } })
              .then((panel) => {
                setLive(panel);
                setConfirm("");
                setLocalError(null);
              })
              .catch((error: unknown) => setLocalError(error instanceof Error ? error.message : "Live control failed"))
              .finally(() => setPending(false));
          }}
        >
          <input
            className="min-h-11 flex-1 rounded-full border border-line bg-bg px-4 text-sm"
            value={confirm}
            placeholder="ARM LIVE TRIAL, KILL LIVE, or RETURN TO PAPER"
            onChange={(event) => setConfirm(event.target.value)}
          />
          <button type="submit" className="min-h-11 rounded-full border border-short px-4 text-sm text-short" disabled={pending}>
            Confirm
          </button>
          <button
            type="button"
            className="min-h-11 rounded-full border border-line px-4 text-sm"
            disabled={pending}
            onClick={() => {
              setPending(true);
              void readLiveAccount()
                .then((probe) => {
                  setAccountProbe(probe);
                  setAccountNote(
                    `${probe.host}. ${probe.suitable ? "Suitable" : "Not suitable"}. ${probe.reason} Wallet user ${probe.walletUserId ?? "unread"}. Trading-preferences identity ${probe.identityVerified ? "verified" : "unverified"}. Margin source ${probe.marginModeSource ?? "unverified"}. Sub-accounts returned ${probe.marginAccounts.length}: ${probe.marginAccounts.map((account) => `id=${account.id ?? "unread"}, sub=${account.isSubAccount ?? "unread"}, margin=${account.marginMode ?? "unread"}, walletMatch=${account.matchesWalletUserId}`).join(" | ") || "none"}. Mode ${probe.marginMode ?? "unread"}. Positions ${probe.positionCount}. Orders ${probe.orderCount}. Leverage ${probe.leverage ?? "unread"}. Product ${probe.product?.symbol ?? "none"} ${probe.product?.settlingAsset ?? "—"}/${probe.product?.quotingAsset ?? "—"} ${probe.product?.contractValue ?? ""}.`.trim(),
                  );
                  setLocalError(null);
                })
                .catch((error: unknown) => setLocalError(error instanceof Error ? error.message : "Account check failed"))
                .finally(() => setPending(false));
            }}
          >
            Check account
          </button>
        </form>
        {accountNote ? <p className="mt-2 text-sm text-muted">{accountNote}</p> : null}
      </section>

      <section className="mt-5 grid gap-3 sm:grid-cols-4">
        <Stat
          label="Account equity"
          value="Not reported"
          hint="No verified exchange-equity calculation is currently exposed. Paper equity is deliberately hidden."
        />
        <Stat
          label="Market sentiment"
          value={sentiment.replace("_", " ")}
          hint={view.sentiment ? `Confidence ${view.sentiment.confidence} · Delta ticker universe` : "Waiting for live ticker read"}
        />
        <Stat
          label="Live contracts"
          value={String(view.health.universe)}
          hint={`${view.health.excluded} excluded by liquidity, spread, freshness or contract checks`}
        />
        <Stat
          label="Ticker age"
          value={view.health.dataAgeMs == null ? "Unavailable" : `${Math.round(view.health.dataAgeMs / 1000)}s`}
          hint={view.health.dataAgeMs == null ? "No verified live ticker timestamp" : "Oldest accepted discovery quote"}
        />
      </section>

      <section className="mt-5 grid gap-4 lg:grid-cols-5">
        <article className="rounded-desk border border-line bg-surface p-4 lg:col-span-2">
          <h2 className="text-sm font-medium text-muted">Agent pipeline</h2>
          <ol className="mt-3 space-y-2">
            {view.agents.map((agent) => (
              <li key={agent.id} className="flex items-start gap-3 rounded-lg bg-surface-2 px-3 py-2">
                <span className="mt-0.5 font-mono text-xs text-gold">{agent.id}</span>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-medium">{agent.name}</p>
                    <span className="font-mono text-xs text-muted">{agent.state}</span>
                  </div>
                  <p className="text-sm text-muted">{agent.summary}</p>
                </div>
              </li>
            ))}
          </ol>
        </article>

        <article className="rounded-desk border border-line bg-surface p-4 lg:col-span-3">
          <div className="flex items-baseline justify-between gap-3">
            <h2 className="text-sm font-medium text-muted">Top three short candidates</h2>
            <p className="font-mono text-xs text-muted">
              {view.workflows.discovery.ran ? view.workflows.discovery.summary : "Discovery idle"}
            </p>
          </div>
          {view.topThree.length === 0 ? (
            <p className="mt-4 text-sm text-muted">
              {view.cold ? "The first cycle is reading Delta perpetuals." : "No name cleared the scanner. Weak names were not forced in."}
            </p>
          ) : (
            <ul className="mt-3 space-y-3">
              {view.topThree.map((c, index) => (
                <li key={c.symbol} className="rounded-lg border border-line px-3 py-3">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="font-mono text-sm">
                      {index + 1}. {c.symbol}
                    </p>
                    <p className={`font-mono text-sm ${tone(c.change24h)}`}>{signed(c.change24h)}%</p>
                  </div>
                  <p className="mt-1 text-sm text-fg">{c.why}</p>
                  <p className="mt-1 text-sm text-muted">
                    Mark {px(c.mark)} · {c.liquidityNote}
                  </p>
                  <p className="mt-1 text-sm text-warn">{c.risks[0]}</p>
                </li>
              ))}
            </ul>
          )}
        </article>
      </section>

      <section className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="Independent weakness" hint="Agent 2 versus the Delta median, not BTC">
          <Rows
            empty="No token is diverging enough."
            rows={view.shifts.slice(0, 5).map((row) => ({
              key: row.symbol,
              left: row.symbol,
              right: signed(row.residual),
              sub: row.reason,
            }))}
          />
        </Panel>
        <Panel title="Trap audit" hint={view.selection?.decision ?? "Not run"}>
          {view.selection ? (
            <div className="space-y-2 text-sm">
              <p>{view.selection.why}</p>
              <p className="text-muted">{view.selection.comparedWith}</p>
              {view.selection.cards.map((card) => (
                <p key={card.symbol} className="font-mono text-xs text-muted">
                  {card.symbol} raw {card.rawScore.toFixed(2)} → {card.adjustedScore.toFixed(2)}
                  {card.memoryPenalty ? ` · penalty ${card.memoryPenalty.toFixed(2)}` : ""}
                  {card.passed ? "" : " · blocked"}
                </p>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">Agent 4 has not judged a slate yet.</p>
          )}
        </Panel>
      </section>

      <section className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="Technical short" hint={view.technical?.classification ?? "No token selected"}>
          {view.technical ? (
            <div className="space-y-2 text-sm">
              {view.technical.structure.map((line) => (
                <p key={line}>{line}</p>
              ))}
              {view.technical.confirmation.map((line) => (
                <p key={line} className="text-muted">
                  {line}
                </p>
              ))}
              {view.technical.rejectReasons.map((line) => (
                <p key={line} className="text-warn">
                  {line}
                </p>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted">15m / 1h / 4h structure runs only after one name survives the audit.</p>
          )}
        </Panel>
        <Panel title="Proposal and risk veto" hint={view.risk?.outcome ?? "No decision"}>
          {view.proposal ? (
            <div className="space-y-2 text-sm">
              <p className="font-medium">
                {view.proposal.action}
                {view.proposal.symbol ? ` · ${view.proposal.symbol}` : ""}
              </p>
              {view.proposal.reasons.map((line) => (
                <p key={line}>{line}</p>
              ))}
              {view.proposal.entry != null && view.proposal.stop != null && view.proposal.tp1 != null ? (
                <p className="font-mono text-xs text-muted">
                  Entry {px(view.proposal.entry)} · stop {px(view.proposal.stop ?? 0)} · tp {px(view.proposal.tp1 ?? 0)} /{" "}
                  {px(view.proposal.tp2 ?? 0)} · qty {view.proposal.qty} · {view.proposal.leverage}x
                </p>
              ) : null}
              <p className="text-gold">{view.risk?.reasons.join(" ")}</p>
              <p className="text-xs text-muted">
                State: proposal, then risk, then {live?.mode === "LIVE" ? "the live adapter" : "a paper fill"}. Last
                exchange status: {live?.lastStatus ?? "none"}.
              </p>
            </div>
          ) : (
            <p className="text-sm text-muted">Agent 6 has not written a ticket.</p>
          )}
        </Panel>
      </section>

      <section className="mt-4">
        <Panel title="Paper simulation positions" hint={view.workflows.management.summary}>
          {view.positions.length === 0 ? (
            <p className="text-sm text-muted">Flat. Discovery still runs.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[36rem] text-left text-sm">
                <thead className="font-mono text-xs text-muted">
                  <tr>
                    <th className="py-2 pr-3 font-normal">Symbol</th>
                    <th className="py-2 pr-3 font-normal">Entry</th>
                    <th className="py-2 pr-3 font-normal">Mark</th>
                    <th className="py-2 pr-3 font-normal">Stop</th>
                    <th className="py-2 pr-3 font-normal">Targets</th>
                    <th className="py-2 font-normal">P&L</th>
                  </tr>
                </thead>
                <tbody>
                  {view.positions.map((position) => (
                    <PositionRow key={position.id} position={position} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {view.queue.filter((q) => q.status === "QUEUED").length > 0 ? (
            <p className="mt-3 text-sm text-muted">
              Queued: {view.queue.filter((q) => q.status === "QUEUED").map((q) => q.symbol).join(", ")}. A queued name
              opens only if a later cycle reconfirms it and the risk engine still agrees.
            </p>
          ) : null}
        </Panel>
      </section>

      <section className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="Token memory" hint="Built only from this desk's records">
          {view.memory.length === 0 ? (
            <p className="text-sm text-muted">Empty on purpose. Agent 7 does not invent prior trades.</p>
          ) : (
            <ul className="space-y-3">
              {view.memory.slice(0, 6).map((profile) => (
                <li key={profile.symbol} className="text-sm">
                  <p className="font-mono">
                    {profile.symbol} · eval {profile.evaluations} · shorts {profile.shortsClosed} ·{" "}
                    {profile.wins}W/{profile.losses}L
                    {profile.squeezeLike ? ` · squeeze-like ${profile.squeezeLike}` : ""}
                  </p>
                  <p className="text-muted">{profile.notes[profile.notes.length - 1]?.detail}</p>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Closed paper simulation trades" hint={`${view.closed.length} shown`}>
          {view.closed.length === 0 ? (
            <p className="text-sm text-muted">No completed short yet.</p>
          ) : (
            <ul className="space-y-2">
              {view.closed.map((position) => (
                <li key={position.id} className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="font-mono">
                    {position.symbol} {position.exitReason}
                  </span>
                  <span className={tone(position.realizedPnl)}>{money(position.realizedPnl)}</span>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </section>

      <section className="mt-4 grid gap-4 lg:grid-cols-2">
        <Panel title="Disagreements" hint="Where agents did not say the same thing">
          {view.disagreements.length === 0 ? (
            <p className="text-sm text-muted">None recorded this cycle.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {view.disagreements.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="System" hint={view.source}>
          <ul className="space-y-1 text-sm text-muted">
            <li>Paper lock: liveTradingEnabled false{view.liveRequested ? " (LIVE_TRADING_ENABLED was ignored)" : ""}</li>
            <li>
              Trial {live?.mode ?? "PAPER"}
              {live?.entriesAllowed ? " · new entries on" : " · new live entries off"}
              {live?.killed ? " · kill latched" : ""}
            </li>
            <li>
              Worker {view.health.worker?.cycleStatus ?? "—"}
              {view.health.entriesBlocked ? " · new entries blocked" : ""}
            </li>
            <li>Paper ledger: isolated from the authenticated Delta account; never use its equity for live sizing.</li>
            <li>Live wallet read: {accountProbe ? (accountProbe.suitable ? "account checks suitable" : "read completed; account not suitable") : "unavailable"}</li>
            <li>Live market source: {view.source} · snapshot {view.generatedAt}</li>
            <li>Data age {view.health.dataAgeMs == null ? "—" : `${Math.round(view.health.dataAgeMs / 1000)}s`}</li>
            <li>{view.generatedAt}</li>
            {view.health.warnings.slice(0, 3).map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
            {view.traces.slice(0, 6).map((trace) => (
              <li key={`${trace.workflow}-${trace.node}`} className="font-mono text-xs">
                {trace.workflow}/{trace.node} {trace.ok ? `${trace.ms}ms` : trace.error}
              </li>
            ))}
          </ul>
          {view.health.halt ? (
            <button
              type="button"
              className="mt-3 min-h-11 rounded-full border border-warn px-4 text-sm text-warn"
              onClick={() => {
                setPending(true);
                void clearDeskHalt()
                  .then((next) => setView(next))
                  .catch((error: unknown) =>
                    setLocalError(error instanceof Error ? error.message : "Could not clear halt"),
                  )
                  .finally(() => setPending(false));
              }}
            >
              Clear paper halt and rescan
            </button>
          ) : null}
        </Panel>
      </section>
    </main>
  );
}

function Stat({
  label,
  value,
  hint,
  valueClass = "text-fg",
}: {
  label: string;
  value: string;
  hint: string;
  valueClass?: string;
}) {
  return (
    <article className="rounded-desk border border-line bg-surface px-4 py-3">
      <p className="font-mono text-xs text-muted uppercase">{label}</p>
      <p className={`mt-1 font-mono text-xl ${valueClass}`}>{value}</p>
      <p className="mt-1 text-xs text-muted">{hint}</p>
    </article>
  );
}

function Panel({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <article className="rounded-desk border border-line bg-surface p-4">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h2 className="text-sm font-medium">{title}</h2>
        <p className="text-right font-mono text-xs text-muted">{hint}</p>
      </div>
      {children}
    </article>
  );
}

function Rows({ rows, empty }: { rows: { key: string; left: string; right: string; sub: string }[]; empty: string }) {
  if (rows.length === 0) return <p className="text-sm text-muted">{empty}</p>;
  return (
    <ul className="space-y-3">
      {rows.map((row) => (
        <li key={row.key}>
          <div className="flex items-baseline justify-between gap-3 font-mono text-sm">
            <span>{row.left}</span>
            <span className="text-short">{row.right}</span>
          </div>
          <p className="text-sm text-muted">{row.sub}</p>
        </li>
      ))}
    </ul>
  );
}

function PositionRow({ position }: { position: PaperPosition }) {
  return (
    <tr className="border-t border-line">
      <td className="py-2 pr-3 font-mono">
        {position.symbol}
        <span className="ml-2 text-xs text-muted">{position.state === "UNVERIFIED" ? "unverified" : "paper"}</span>
      </td>
      <td className="py-2 pr-3 font-mono">{px(position.entryPrice)}</td>
      <td className="py-2 pr-3 font-mono">{px(position.markPrice)}</td>
      <td className="py-2 pr-3 font-mono">{px(position.stopPrice)}</td>
      <td className="py-2 pr-3 font-mono">
        {px(position.tp1)} / {px(position.tp2)}
      </td>
      <td className={`py-2 font-mono ${tone(position.unrealizedPnl)}`}>{money(position.unrealizedPnl)}</td>
    </tr>
  );
}
