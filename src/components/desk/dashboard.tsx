import { useEffect, useState, type ReactNode } from "react";
import { clearDeskHalt, runDeskCycle } from "@/lib/desk/server";
import type { DeskView, PaperPosition } from "@/lib/desk/types";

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

export function DeskDashboard({ initial }: { initial: DeskView }) {
  const [view, setView] = useState(initial);
  const [pending, setPending] = useState(false);
  const [auto, setAuto] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    const cycle = async () => {
      setPending(true);
      try {
        const next = await runDeskCycle();
        if (!stop) {
          setView(next);
          setLocalError(null);
        }
      } catch (error) {
        if (!stop) setLocalError(error instanceof Error ? error.message : "Cycle failed");
      } finally {
        if (!stop) setPending(false);
      }
    };
    if (initial.cold) void cycle();
    if (!auto) return () => {
      stop = true;
    };
    const id = window.setInterval(() => void cycle(), 60_000);
    return () => {
      stop = true;
      window.clearInterval(id);
    };
  }, [auto, initial.cold]);

  const sentiment = view.sentiment?.sentiment ?? "WAITING";

  return (
    <main className="mx-auto min-h-screen max-w-6xl px-4 py-5 pb-16 sm:px-6">
      <header className="flex flex-col gap-4 border-b border-line pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <p className="font-mono text-xs tracking-widest text-gold uppercase">Delta perpetuals · short only</p>
          <h1 className="mt-1 text-3xl font-semibold tracking-tight">Shortline</h1>
          <p className="mt-1 max-w-xl text-sm text-muted">
            Seven agents share one paper book. They keep scanning the live Delta universe while any short is open.
            Nothing is sent to the exchange.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full border border-line bg-surface px-3 py-2 font-mono text-xs text-gold">
            PAPER · LIVE OFF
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
            {pending ? "Reading Delta…" : "Run cycle"}
          </button>
          <button
            type="button"
            className="min-h-11 rounded-full border border-line px-4 text-sm text-fg"
            onClick={() => setAuto((v) => !v)}
          >
            {auto ? "Auto 60s" : "Auto off"}
          </button>
        </div>
      </header>

      {localError || view.error ? (
        <p className="mt-4 rounded-desk border border-short/40 bg-surface px-4 py-3 text-sm text-short">
          {localError || view.error}
        </p>
      ) : null}

      <section className="mt-5 grid gap-3 sm:grid-cols-4">
        <Stat label="Equity" value={money(view.account.equity)} hint={`Cash ${money(view.account.cash)}`} />
        <Stat
          label="Open P&L"
          value={money(view.account.unrealizedPnl)}
          hint={`Realised ${money(view.account.realizedPnl)}`}
          valueClass={tone(view.account.unrealizedPnl)}
        />
        <Stat
          label="Sentiment"
          value={sentiment.replace("_", " ")}
          hint={view.sentiment ? `Confidence ${view.sentiment.confidence}` : "Waiting for the first read"}
        />
        <Stat
          label="Universe"
          value={String(view.health.universe)}
          hint={`${view.health.excluded} excluded · margin ${money(view.account.marginUsed)}`}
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
              <p className="text-xs text-muted">State: proposal, then risk, then paper fill. Exchange-confirmed: no.</p>
            </div>
          ) : (
            <p className="text-sm text-muted">Agent 6 has not written a ticket.</p>
          )}
        </Panel>
      </section>

      <section className="mt-4">
        <Panel title="Open shorts" hint={view.workflows.management.summary}>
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
        <Panel title="Closed paper trades" hint={`${view.closed.length} shown`}>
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
            <li>Live trading enabled: false{view.liveRequested ? " (a true flag was ignored)" : ""}</li>
            <li>Drawdown {(view.account.drawdownPct * 100).toFixed(1)}% · fees {money(view.account.feesPaid)}</li>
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
        <span className="ml-2 text-xs text-muted">paper</span>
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
