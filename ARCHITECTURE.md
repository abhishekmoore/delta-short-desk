# Shortline architecture

This document describes the code in this repository. It is not a proposal.

Paper is the default execution mode. A separate, explicitly armed live-trial subsystem exists under `src/lib/desk/live/`; it uses authenticated Delta India REST calls, exchange reconciliation, protective stop verification, and a one-hour trial gate. `resolveConfig.liveTradingEnabled` remains hard-locked false for the paper risk engine; it is not the live-trial authorization switch.

## 1. Overall system

Shortline is a TanStack Start app.

- The browser renders `src/components/desk/dashboard.tsx`. Every 15 seconds it calls `readDeskState`, which reads the last snapshot. It does not schedule the bot.
- **Run one cycle** calls `runDeskCycle` once. That is a manual pass, not the clock.
- The clock is `createDeskWorker` in `src/lib/desk/worker.ts`. `src/lib/desk/worker.server.ts` starts it from the Vite dev plugin (`deskWorkerPlugin` in `vite.config.ts`) and can also be started by `npm run desk:worker` (`src/lib/desk/worker-main.ts`) or by the Nitro plugin `server/plugins/shortline-worker.ts`.

One worker tick takes a database lease, then runs one phase. The first phase after process start is `manage` (`runManagementPass`). The next is `full` (`runDesk`). Later ticks are `full`. Both phases call `executeDeskCycle` in `src/lib/desk/cycle.ts`. A promise chain in the worker and another in `cycle.server.ts` stop overlapping passes in one process. `claimWorkerLease` stops a second process from running a pass while the lease is held. The lease is single-instance. It does not coordinate a cluster.

`DeskGraph` in `src/lib/desk/graph.ts` is the orchestration layer: named steps, timeouts, parallel candle fetches, and a trace. LangGraph.js is not installed. Decisions are deterministic functions. No LLM writes a trade, a price, or a memory note.

## 2. The seven agents

| Agent | Module | Responsibility |
|---|---|---|
| 1 Sentiment | `src/lib/desk/agents/sentiment.ts` `analyseSentiment` | Median, breadth, and dispersion of eligible Delta perpetuals. Labels: BULLISH, BEARISH, NEUTRAL, HIGH_VOLATILITY, UNCERTAIN. Does not pick a token. |
| 2 Rotation | `src/lib/desk/agents/rotation.ts` `analyseRotation` | Residual versus Agent 1's median. Independent weakness and relative strength. |
| 3 Scanner | `src/lib/desk/agents/scanner.ts` `scanTopThree` | Scores the eligible universe and returns at most three names above `minScannerScore`. |
| 4 Auditor | `src/lib/desk/agents/auditor.ts` `auditCandidates` | SELECT, REJECT_ALL, or WAIT. Applies memory and trap penalties. |
| 5 Technical | `src/lib/desk/agents/technical.ts` `analyseTechnical` | 15m entry, 1h direction, 4h context. Classifications: CONFIRMED_SHORT_SETUP, DEVELOPING_SHORT_SETUP, INVALID_SETUP, NO_TRADE. |
| 6 Execution | `src/lib/desk/agents/execution.ts` `proposeShort` plus `managePositions` in `paper.ts` | Proposal and the open-short lifecycle. Actions: ENTER_SHORT, WAIT, REJECT. |
| 7 Memory | `src/lib/desk/agents/memory.ts` | Counters and notes from recorded evaluations, rejections, selections, opens, partial covers, and closes. |

## 3. How agents communicate

They do not chat. Each function returns a typed object from `src/lib/desk/types.ts`. On a full cycle, `runDiscovery` runs:

1. `agent1-sentiment`
2. `agent2-rotation` reads the sentiment report, including its median.
3. `agent3-scanner` reads sentiment and the rotation weakness set. A rotation name gets a small score boost. The scanner still scores every eligible contract.
4. `agent4-auditor` reads the top three, sentiment, relative-strength flags, and `TokenProfile` rows loaded from the database.
5. `agent5-technical` runs only after SELECT. Its candle step calls `DeskGraph.parallel` for 15m, 1h, and 4h.
6. `agent6-proposal` reads the technical report, the live quote, equity, the token profile, and `allInCost`.

Disagreements are explicit strings. Examples produced by `runDiscovery`: Agent 3's first name is not Agent 4's pick; Agent 4 selected a name but Agent 6 will not enter; Agent 1 is bullish while Agent 6 still proposes a short. The risk engine is the veto, not another vote.

Workflow A is a separate graph node, `agent6-manage-open-shorts`. It uses `managementQuotes`, not the filtered discovery list. `onManaged` persists that book before discovery is awaited. A later discovery failure cannot roll the stop back.

## 4. Two market-data paths

`fetchTickers` loads `GET {DELTA_API_BASE}/v2/tickers` once per cycle (12s timeout, two retries). The worker also opens the public India market socket `wss://public-socket.india.delta.exchange`, channel `ticker`, with heartbeats. It subscribes to the perpetual symbols from that REST response. `symbols: ["all"]` acknowledges and heartbeats, but a 20s probe received no ticker frame, so it is not used. Fresh socket marks overlay the REST rows. If REST throws and the socket still has fresh marks, those marks are the fallback for open-position management. The socket never places an order. A stale or down socket leaves execution on REST and blocks new entries when the book is not fresh.

Discovery (`selectUniverse` in `src/lib/desk/universe.ts`) keeps a contract only when all of these hold:

- `perpetual_futures`, trading status `operational`, symbol ending in USD or USDT
- live bid and ask, spread at or under `maxSpreadBps` (45)
- 24h turnover at least `minTurnoverUsd` ($75,000)
- a finite ticker timestamp, age between -5s and `maxDataAgeMs` (180s). A missing timestamp is stale
- a positive contract value
- a loaded product spec that `specFromProduct` marks tradable

`dataAgeMs` on the view is the oldest accepted discovery quote (`oldestQuoteAge`), not the freshest.

Management (`buildManagementQuotes`) keeps a row for an open symbol when the mark is positive and the timestamp is fresh. Wide spreads stay. Missing, stale, or timestamp-less rows are omitted. `managePositions` then marks that symbol `UNVERIFIED` and does not fill a stop.

Fewer than eight eligible contracts blocks new entries. It does not skip management. A thrown discovery pass returns the book that management already saved, with `entriesBlocked` true and `account.halted` unchanged.

## 5. Cycle persistence

`executeDeskCycle`:

1. Writes a heartbeat into the runtime object.
2. `loadBook`. On failure the view is unhealthy, entries stay blocked, and the function does not save a blank account over the failed read.
3. `fetchTickers`. On failure every non-closed position becomes `UNVERIFIED`, the book is saved, and entries are blocked. No stop is filled.
4. Builds management quotes for open symbols.
5. If this is a full cycle, `fetchProducts` (10-minute cache in `cycle.server.ts`). A spec failure blocks entries. The startup phase does not call product specs.
6. `orchestrate`.
7. `saveCycle` writes the final book, view, and runtime.

`saveCycle` in `src/lib/desk/store.ts` is one `sql.transaction`: account, positions, queue (delete then insert), token memory, agent reports, audit event, snapshot, runtime, then a two-day cleanup of reports and audit rows. Unique index `paper_position_one_open_symbol` rejects a second `OPEN` or `UNVERIFIED` row for a symbol.

Runtime columns live in `desk_runtime` (`migrations/0003_shortline_reliability.sql`): heartbeat, last management, last discovery, last ticker, last candle, recovery flag, entries-blocked flag, cycle status, owner, lease expiry.

## 6. Top three

`scoreCandidate` uses weakness versus the universe median, capped so a crash cannot dominate. It penalises a 24h change worse than -12%, a mark pinned near the 24h low, thin open interest, a wide spread, a dead tape, and chaotic range. Turnover percentile, open interest, and a rotation overlap add points. Names below `minScannerScore` (1) are dropped. At most three are returned. Fewer is allowed.

## 7. Agent 4 trap audit

`memoryPenalty` reads stored counters: `squeezeLike`, `failedFollowthroughs`, and a losing closed-short record. Relative strength from Agent 2 adds a hard block. Funding below -0.02 adds a warning and a penalty. It does not claim a stop-hunt will not happen.

Adjusted score must clear `minAuditScore` (2.5). Uncertain sentiment forces WAIT. No passing card forces WAIT or REJECT_ALL. Otherwise the highest adjusted score is selected, with a comparison string against the other cards.

Partial-close notes are on the profile. They do not by themselves add fee totals. The close note is where fees, slippage, and realised P&L are added once.

## 8. Agent 5

Candles come from `GET /v2/history/candles`. Missing history is `NO_TRADE`. A 15m drop greater than 2.2 ATR, RSI under 30, or RSI over 62 is `NO_TRADE`. Confirmed requires a 1h lower high under the 1h EMA20, 4h context that is not outright bullish, and either a 15m rejection or negative MACD histogram plus enough confirmation lines. Anything partial is `DEVELOPING_SHORT_SETUP`, which Agent 6 will not enter.

## 9. Planned loss, specs, and Agent 6

`allInCost` / `qtyForBudget` in `src/lib/desk/costs.ts` are the only sizing formula. Agent 6, `evaluateRisk`, the stored `PaperPosition.plannedLoss`, and Agent 7 all use that number. `evaluateRisk` does not recompute a price-only loss over an approved all-in figure.

```text
planned loss = |stop - entry| * qty * contractValue
             + fee on entry notional
             + fee on stop notional
             + slippage bps on entry notional
             + slippage bps on stop notional
```

`SLIPPAGE_BPS` (default 5, max 100) is a configured assumption. The code does not measure book impact. The paper fill still sells the bid and covers a stop at `max(stop, ask)`, so the gap is in the fill price and the basis points are an extra cash debit. Both are in the planned-loss number. The limitation is stated on the proposal.

On `CONFIRMED_SHORT_SETUP`, raw entry is the bid and the raw stop is entry plus 1.6 × 15m ATR. `alignShortPrices` floors entry and targets to the tick and ceils the stop. A stop wider than 12% of price after alignment is a pass. Targets are 1.4R and 2.4R below the aligned entry.

The risk fraction starts from setup quality and is scaled by volatility, turnover, drawdown, and the token's recorded win rate and squeeze count. It is clamped between `minRiskFrac` (0.15%) and `maxRiskFrac` (1.2%). Quantity is the largest whole-contract size whose all-in loss fits `equity * riskFrac`.

Leverage is the smallest integer from 1 up to `min(maxLeverage, maxExchangeLeverage)` that fits `maxMarginUtil` (40%). `maxExchangeLeverage` is `floor(1 / initial_margin)`, and never above the desk cap (3). A missing initial margin yields 1. The risk engine uses the proposal's exchange cap, not a generic 3x, and not the leverage digit Agent 6 happened to pick as if it were a higher ceiling.

`src/lib/desk/specs.ts` loads symbol, product id, contract type, notional type, contract value, unit currency, tick, initial margin, position size limit, minimum size, and taker/maker commission. Tradable means: perpetual, notional `vanilla`, positive contract value and tick, quote and settlement USD or USDT. Inverse and other types are excluded. Fee bps comes from the taker commission when the product has one, otherwise `feeBps` (5).

BTCUSD in the tests is a fixture (`contract_value` 0.001, `tick_size` 0.5, `initial_margin` 0.5, so the exchange cap is 2). It is not a hardcoded trade.

## 10. Management

`managePositions` walks every open or unverified short:

- No fresh quote: state `UNVERIFIED`, warning, no exit price, no stop event.
- Ask at or through the stop: cover the full remaining quantity at `max(stop, ask)`. The gap is the recorded exit.
- Ask through target 1 with size of at least 2: cover `floor(qty / 2)`, charge that slice's exit fee and exit slippage once, move the stop to entry.
- Ask through target 2: cover the rest.

`closeQty` releases margin in proportion to quantity. Realised P&L for the slice is gross minus the proportional remaining entry fee, the proportional remaining entry slippage, the exit fee, and the exit slippage. Those remaining buckets shrink. `position.fees` accumulates exit fees on top of the entry fee already stored at open. It does not add a previous slice's exit fee again. Account cash receives released margin plus gross, minus exit fee and exit slippage. Entry costs were already taken out of cash at open. When the short is flat, cash change versus the start equals realised P&L.

Short mark P&L is `(entry - mark) * qty * contractValue`.

## 11. Agent 7

Writers: `rememberEvaluation`, `rememberSelection`, `rememberRejection`, `rememberOpen`, `rememberPartial`, `rememberClose`. Nothing else appends notes.

`rememberPartial` records the slice quantity, realised P&L, fee, and slippage. It does not add those fees onto the profile totals.

`rememberClose` adds `position.fees`, `position.slippagePaid`, and `position.realizedPnl` once. Planned risk in the note is `position.plannedLoss` (the all-in figure). A stop whose favourable excursion stayed under 20% of that planned risk and whose adverse excursion reached about 90% of it is `squeeze_like` plus `failedFollowthroughs`. The comparison uses `max(plannedLoss, 1)` only as a floor so a zero plan cannot divide the rule. The note still prints the stored plan.

The next cycle loads `token_memory` and Agent 4 applies `memoryPenalty` to those counters. Unverified model prose is not a writer. There is no model.

## 12. Risk engine

`evaluateRisk` in `src/lib/desk/risk.ts` is separate from Agent 6. Outcomes:

- `HALT_TRADING` if the live flag were ever not false, the account is already halted, or drawdown versus `peakEquity` is at least `haltDrawdown` (12%). This is the path that sets `account.halted`.
- `WAIT` when Agent 6 said wait, when position capacity is full (`queue: true`), when margin room is gone, or when aggregate open planned loss leaves no room under `maxPortfolioRiskFrac` (default 2.4% of equity).
- `REJECT` when the stop is not above entry, the symbol is already open or unverified, one contract's all-in loss breaks the trade cap, the size is under the contract minimum, or the exchange leverage cap cannot fund one contract.
- `APPROVE_WITH_REDUCED_SIZE` when quantity is cut for margin, the exchange position-size limit, the all-in trade cap, or the portfolio ceiling.
- `APPROVE` otherwise.

The approved planned loss is `allInCost` of the approved quantity. Open risk is the sum of stored `plannedLoss` values. There is no correlation feed. The sum treats open shorts as able to lose together.

The engine does not return an order payload.

After approval, `orchestrate` checks the symbol again and calls `openShort` with the approved quantity, the proposal's fee and slippage bps, and `decision.approvedPlannedLoss`.

## 13. Queue

`dropStaleQueue` expires rows past `expiresAt` and drops every queued row whose fresh mark is missing, at or through the stored stop, or at or through the stored first target. The head is not special.

`queuedReconfirm` returns a queued row only when this cycle's proposal is `ENTER_SHORT` for that same symbol. The open uses the proposal's tick-aligned prices and a new `evaluateRisk` call. A proposal that is not `ENTER_SHORT` does not consume the queue. A fresh proposal for a different symbol is not blocked by a stale head.

## 14. Database

`migrations/0002_shortline.sql` and `migrations/0003_shortline_reliability.sql`.

Applied by `src/lib/db.ts` for PGLite and by `scripts/migrate.mjs` when `DATABASE_URL` is set.

- `paper_account` — one row, `id = primary`. Cash, realised P&L, peak equity, halt, fees.
- `paper_position` — one row per paper short. `payload` is the full position. Partial unique index on symbol while state is `OPEN` or `UNVERIFIED`.
- `token_memory` — one row per symbol.
- `trade_queue` — replaced each cycle inside the same transaction as the account.
- `agent_report`, `audit_event` — cycle diagnostics, deleted after two days.
- `desk_snapshot` — latest `DeskView`.
- `desk_runtime` — heartbeat, pass timestamps, recovery, entries blocked, lease.

Postgres (`DATABASE_URL`) is the store for unattended paper trading. PGLite is on disk (`PGLITE_DATA_DIR` or `data/pglite`). In-memory PGLite is not used. There is no Redis.

A restarted process calls `loadBook` against that directory or Postgres. The integration test closes PGLite, opens the same directory, and still sees the open short before the management pass.

## 15. Market data client

`src/lib/desk/delta.ts`

- `fetchTickers`: `GET /v2/tickers`
- Public market socket: `wss://public-socket.india.delta.exchange`, subscribe `{type:"subscribe", payload:{channels:[{name:"ticker", symbols:[...] }]}}` with the perpetual symbols from REST, not `["all"]`. No API key. Heartbeat every ~30s. Silence past 35s reconnects. A socket that does not open within 35s is closed and retried. This is market data only.
- `fetchProducts`: `GET /v2/products?contract_types=perpetual_futures&states=live`
- `fetchCandles`: `GET /v2/history/candles?resolution=15m|1h|4h`

Ticker timestamps may be microseconds, milliseconds, or seconds (`tickerTimeMs`).

## 16. Paper account

`openShort` debits margin, the entry fee, and the entry slippage from cash. Starting equity is $10,000 when no account row exists. An existing row is never replaced with a fresh account just because the process restarted.

`equityOf` is cash plus locked margin plus unrealised P&L on open and unverified shorts.

The paper book labels an open row `paper` and an unverified row `unverified`; its `exchangeConfirmed` is always false and its `source` is `paper`. The separate live-trial book is sourced from Delta exchange positions and is displayed independently by the live panel.

## 17. Health

`assessHealth` in `src/lib/desk/health.ts` is unhealthy when:

- persistence failed
- `recoveryOk` is false
- heartbeat is missing or older than 2.5 × `DESK_CYCLE_MS`
- last successful management is missing or older than that same budget
- any open short is `UNVERIFIED`

`GET /api/health` returns 200 or 503. `paper` is true only when the trial gate is in paper execution. `liveMode` can be `LIVE` while `paper` is false and `liveTradingEnabled` is still the resolved lock (`resolveConfig` ignores `LIVE_TRADING_ENABLED=true`). `liveEntries: false` with `liveMode: LIVE` always includes a reason. `marketData` is the state the worker published on `desk_runtime` (`down`, `connecting`, `live`, `stale`). It is not read from a second copy of the socket. `live` requires a fresh tick and a publication newer than 35 seconds. `lossGuard` stays `unknown` in paper mode, and `lossGuardEvaluation` is `not_evaluated_paper_mode`. The live ledger is not queried to fill it. `entriesBlocked` is the stored runtime column. `liveEntryEligible` is a separate field and is false in paper mode, when the market is not a fresh live tick, or when the loss guard is not active. `commit` is `SHORTLINE_COMMIT` only when that value is a git SHA. The body does not include the worker owner, keys, or wallet. A database throw is 503.

`buildView` sets `health.halt` only from `account.halted`. A discovery failure or a thin universe sets `entriesBlocked` and does not halt the account. `readDesk` recomputes operational health from the current runtime so a stale snapshot cannot keep reporting a dead worker as healthy.

## 18. Dashboard

`src/routes/index.tsx` loads `readDeskState`. An empty database shows a cold view whose health is not ok until the worker has recovered and heartbeated.

The page shows sentiment, the weakness list, the top three, all seven agent states, the audit, the technical classification, the proposal, the risk outcome, open shorts, the queue, token memory, closed paper trades, disagreements, worker status, and whether new entries are blocked.

## 19. Errors and safety

- Node timeouts throw from `withTimeout`. Management is saved before discovery is awaited. If something throws after that save, the catch returns the managed book rather than the pre-pass book, and the final save keeps the stop.
- Stale or missing quotes do not trigger stops.
- Halt blocks new shorts only. Clearing the paper halt clears the flag and runs a full cycle. It does not restore equity.
- No API key is required for public market-data calls. Live account and order calls use `src/lib/desk/live/http.ts` and require server-side `DELTA_API_KEY` / `DELTA_API_SECRET`. Never commit `.env` or expose credentials to the browser.

## 20. Deployment

`npm run dev` serves the app and the worker. `npm run build` runs the Vite/Nitro build, copies PGLite assets, and `scripts/migrate.mjs`.

A Vercel serverless isolate will not keep the interval or an on-disk PGLite directory. The UI can be deployed. Unattended paper trading needs a long-running Node process and `DATABASE_URL` whenever the local disk is ephemeral. Do not run two workers.

## Live execution subsystem

The live path is separate from paper orchestration and is gated by `DESK_LIVE_UNLOCK`, a database-backed one-hour trial, a worker lease epoch, and the locked management-token directory. `src/lib/desk/live/risk-policy.ts` is the only place live risk numbers are accepted. A missing key is a refusal, not a permissive default. `src/lib/desk/live/session.ts` reconciles positions and open orders before any mutation. It sizes isolated shorts from the configured margin fraction, then constrains quantity by the per-trade planned-loss fraction, the tighter of the configured daily loss and drawdown, the exchange leverage cap, fees, funding, and the configured reserve. Hard ceilings remain 5x leverage, 2x outage leverage, 5% margin, 1.2% per trade, 20% reserve, one live position, 12% drawdown, and three consecutive losses. Configuring the policy does not enable live entries. `resolveConfig` still forces `liveTradingEnabled` false. Outage management does not open entries. If the policy is missing it uses the outage ceiling of 2 and does not invent a loss-flatten number; stops are still restored. Paper risk is separate: max leverage 3, max 2 positions, 40% margin utilisation, 1.2% per trade, 12% halt drawdown, $10,000 starting equity. Expiry and kill stop new entries and keep managing an open short; expiry does not flatten and does not return to paper. Protective orders must be exchange-confirmed for the filled size. Timeouts are reconciled before any retry. KILL LIVE blocks entries and uses reduce-only limit exits; RETURN TO PAPER requires confirmed flat positions and an empty order book. See `deploy/OPERATIONS.md` for operator procedures and limitations.

## Known limits

- Paper fills remain simulated; the separate live-trial path uses Delta India production endpoints only when its gates are satisfied.
- Slippage is a flat basis-point assumption on top of bid/ask fills.
- Portfolio risk is the sum of planned losses. Correlation is not estimated.
- The worker lease covers one active process, not a multi-node cluster.
- Agent 5 needs candle history. A short history is `NO_TRADE`.
- Sentiment is a 24h cross-section of eligible perpetuals.
- LLM synthesis is absent so the desk cannot invent a lesson or a price.
- Inverse contracts are visible as exclusions and are not traded.
