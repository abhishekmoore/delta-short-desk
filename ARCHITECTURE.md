# Shortline architecture

This document describes the code in this repository. It is not a proposal.

## 1. Overall system

Shortline is a TanStack Start app. The browser renders `src/components/desk/dashboard.tsx`. Server functions in `src/lib/desk/server.ts` call `src/lib/desk/cycle.server.ts`, which is the only place that talks to Delta and to the database.

One cycle does two workflows and then joins them:

- Workflow A, management: `managePositions` in `src/lib/desk/paper.ts`.
- Workflow B, discovery: `runDiscovery` in `src/lib/desk/orchestrate.ts`.

`Promise.allSettled` runs both. A discovery failure still keeps the management result, so a fresh quote can still hit a paper stop. New risk is not opened when discovery fails.

There is no exchange order client. `resolveConfig` in `src/lib/desk/types.ts` always sets `liveTradingEnabled` to `false`.

Orchestration is `DeskGraph` in `src/lib/desk/graph.ts`: named steps, shared state, timeouts, parallel candle fetches, and a trace. LangGraph.js is not installed. Decisions are deterministic functions. No LLM writes a trade, a price, or a memory note.

## 2. The seven agents

| Agent | Module | Responsibility |
|---|---|---|
| 1 Sentiment | `src/lib/desk/agents/sentiment.ts` `analyseSentiment` | Median, breadth, and dispersion of eligible Delta perpetuals. Labels: BULLISH, BEARISH, NEUTRAL, HIGH_VOLATILITY, UNCERTAIN. Does not pick a token. |
| 2 Rotation | `src/lib/desk/agents/rotation.ts` `analyseRotation` | Residual versus Agent 1's median. Independent weakness and relative strength. |
| 3 Scanner | `src/lib/desk/agents/scanner.ts` `scanTopThree` | Scores the whole eligible universe and returns at most three names above `minScannerScore`. |
| 4 Auditor | `src/lib/desk/agents/auditor.ts` `auditCandidates` | SELECT, REJECT_ALL, or WAIT. Applies memory and trap penalties. |
| 5 Technical | `src/lib/desk/agents/technical.ts` `analyseTechnical` | 15m entry, 1h direction, 4h context. Classifications: CONFIRMED_SHORT_SETUP, DEVELOPING_SHORT_SETUP, INVALID_SETUP, NO_TRADE. |
| 6 Execution | `src/lib/desk/agents/execution.ts` `proposeShort` plus `managePositions` | Proposal and the open-short lifecycle. Actions: ENTER_SHORT, WAIT, REJECT. |
| 7 Memory | `src/lib/desk/agents/memory.ts` | Counters and notes from recorded evaluations, rejections, selections, opens, and closes. |

## 3. How agents communicate

They do not chat. Each function returns a typed object from `src/lib/desk/types.ts`. `DeskGraph.step` runs them in order on the discovery workflow:

1. `agent1-sentiment`
2. `agent2-rotation` reads the sentiment report, including its median.
3. `agent3-scanner` reads sentiment and the rotation weakness set. A rotation name gets a small score boost. The scanner still scores every eligible contract.
4. `agent4-auditor` reads the top three, sentiment, relative-strength flags, and `TokenProfile` rows.
5. `agent5-technical` runs only after SELECT. Its candle step calls `DeskGraph.parallel` for 15m, 1h, and 4h.
6. `agent6-proposal` reads the technical report, the live quote, equity, and the token profile.

Disagreements are explicit strings. Examples already produced by `runDiscovery`: Agent 3's first name is not Agent 4's pick; Agent 4 selected a name but Agent 6 will not enter; Agent 1 is bullish while Agent 6 still proposes a short. The risk engine is the veto, not another vote.

Workflow A is a separate graph node, `agent6-manage-open-shorts`. It does not wait for the book to be flat.

## 4. Workflow from Delta to a paper short

`cycle.server.ts` `readOrRun`:

1. Load the last snapshot if this is not a forced cycle.
2. `fetchTickers` from `DELTA_API_BASE` (default `https://api.india.delta.exchange/v2/tickers`).
3. `selectUniverse` in `src/lib/desk/universe.ts`.
4. Load the book from Postgres or PGLite.
5. `orchestrate`.
6. `buildView` in `src/lib/desk/view.ts`.
7. `saveCycle` in `src/lib/desk/store.ts`.

If the ticker call throws and a previous snapshot exists, that snapshot is returned with `health.ok = false` and the book is not marked against fake prices. If fewer than 8 contracts pass the filter, new shorts are halted.

Inside `orchestrate`, after the join:

- Close events update Agent 7.
- A queued name is opened only when this cycle's proposal is `ENTER_SHORT` for that same symbol, the mark has not traded through the stored stop or first target, and `evaluateRisk` approves.
- Otherwise the fresh proposal is sent to `evaluateRisk`.
- `APPROVE` or `APPROVE_WITH_REDUCED_SIZE` calls `openShort`.
- `WAIT` with `queue: true` stores a `QueuedProposal`.
- `HALT_TRADING` sets `account.halted`. Existing paper stops are unchanged.

States shown on the desk: candidate (Agent 3), proposal (Agent 6), paper fill (`source: "paper"`), exchange-confirmed (`false` on every position).

## 5. Top three

`scoreCandidate` uses the weakness versus the universe median, capped so a crash cannot dominate. It penalises a 24h change worse than -12%, a mark pinned near the 24h low, thin open interest, a wide spread, a dead tape, and chaotic range. Turnover percentile, open interest, and a rotation overlap add points. Names below `minScannerScore` (1) are dropped. At most three are returned. Fewer is allowed.

## 6. Agent 4 trap audit

`memoryPenalty` reads only stored counters: `squeezeLike`, `failedFollowthroughs`, and a losing closed-short record. Relative strength from Agent 2 adds a hard block. Funding below -0.02 adds a warning and a penalty. It does not claim a stop-hunt will not happen.

Adjusted score must clear `minAuditScore` (2.5). Uncertain sentiment forces WAIT. No passing card forces WAIT or REJECT_ALL. Otherwise the highest adjusted score is selected, with a comparison string against the other cards.

## 7. Agent 5

Candles come from `GET /v2/history/candles`. Missing history is `NO_TRADE`. A 15m drop greater than 2.2 ATR, RSI under 30, or RSI over 62 is `NO_TRADE`. Confirmed requires a 1h lower high under the 1h EMA20, 4h context that is not outright bullish, and either a 15m rejection or negative MACD histogram plus enough confirmation lines. Anything partial is `DEVELOPING_SHORT_SETUP`, which Agent 6 will not enter.

## 8. Agent 6

On `CONFIRMED_SHORT_SETUP`, entry is the bid. Stop is entry plus 1.6 × 15m ATR. A stop wider than 12% of price is a pass. First target is 1.4R, second is 2.4R.

The risk fraction starts from setup quality and is scaled by volatility, turnover, drawdown, and the token's recorded win rate and squeeze count. It is clamped between `minRiskFrac` (0.15%) and `maxRiskFrac` (1.2%). Quantity is `floor(equity * riskFrac / (stopDistance * contractValue))`. Leverage is the smallest integer from 1 to `maxLeverage` (3) that fits `maxMarginUtil` (40%).

Management, every cycle, for each open short:

- Missing quote: leave the position alone and warn.
- Ask through the stop: cover at the worse of stop and ask.
- Ask through target 1 with size of at least 2: cover half, move the stop to entry.
- Ask through target 2: cover the rest.

Short P&L is `(entry - price) * qty * contractValue`. Fees are `feeBps` (5) per side.

## 9. Agent 7

`rememberEvaluation`, `rememberSelection`, `rememberRejection`, `rememberOpen`, and `rememberClose` are the only writers. A stop whose favourable excursion stayed under 20% of planned risk and whose adverse excursion reached about the planned risk is stored as `squeeze_like` and `failedFollowthroughs`. Notes keep the prices that were recorded. An empty book starts with an empty memory. Agent 4 reads those profiles on the next cycle.

## 10. Scanning while a position is open

`orchestrate` always calls `runDiscovery`, even when `book.positions` already contains an open short. The test `keeps discovery running while a short is already open` locks that in. Management marks the open short in the same cycle. A new entry still has to pass capacity (`maxPositions` 2), margin, and the duplicate-symbol check.

## 11. Risk engine

`evaluateRisk` in `src/lib/desk/risk.ts` is separate from Agent 6. Outcomes:

- `HALT_TRADING` if the live flag were ever not false, the account is already halted, or drawdown versus `peakEquity` is at least `haltDrawdown` (12%).
- `WAIT` when Agent 6 said wait, when position capacity is full (`queue: true`), or when margin room is gone.
- `REJECT` when the stop is not above entry, the symbol is already short, one contract breaks the loss cap, or there is no ticket.
- `APPROVE_WITH_REDUCED_SIZE` when quantity is cut to fit margin or the loss cap.
- `APPROVE` otherwise.

The engine does not return an order payload for Delta.

## 12. Database

`migrations/0002_shortline.sql`, applied by `src/lib/db.ts` (PGLite) or `scripts/migrate.mjs` (Postgres when `DATABASE_URL` is set).

- `paper_account` — one row, `id = primary`. Cash, realised P&L, peak equity, halt, fees.
- `paper_position` — one row per paper short. `payload` is the full position. Indexed by symbol.
- `token_memory` — one row per symbol. `payload` is the `TokenProfile`.
- `trade_queue` — current queue items.
- `agent_report` — one row per agent per cycle.
- `audit_event` — cycle outcome, disagreements, warnings.
- `desk_snapshot` — latest `DeskView` used by the page.

Reports and audit rows older than two days are deleted. There is no Redis.

## 13. Market data

`src/lib/desk/delta.ts`

- `fetchTickers`: `GET {DELTA_API_BASE}/v2/tickers`, two tries, 12s timeout.
- `fetchCandles`: `GET /v2/history/candles?resolution=15m|1h|4h`.

`selectUniverse` keeps `perpetual_futures` with status `operational`, a USD or USDT symbol, a live bid and ask, spread inside 45 bps, 24h turnover of at least $75,000, a contract value, and a ticker newer than 180 seconds. Everything else is stored as an exclusion with a reason. No symbol is hardcoded in or out.

## 14. Paper execution

`openShort` and `managePositions` in `src/lib/desk/paper.ts`. Starting equity is $10,000. Opening debits margin and the entry fee from cash. Closing returns margin and gross P&L minus the exit fee. `equityOf` is cash plus locked margin plus unrealised. The UI labels these rows as paper and not exchange-confirmed.

Delta demo trading is not wired. Public market data is live. Fills are simulated.

## 15. Dashboard

`src/routes/index.tsx` loads `readDeskState`. The first visit with an empty snapshot runs a cycle on the server. Later visits reuse the snapshot until **Run cycle** or the 60s auto timer calls `runDeskCycle`.

The page shows sentiment, the weakness list, the top three, all seven agent states, the audit, the technical classification, the proposal, the risk outcome, open shorts, the queue, token memory, closed paper trades, disagreements, and health. `GET /api/health` returns `{ ok, paper: true, liveTradingEnabled: false, service: "shortline" }`.

## 16. Errors and safety

- Node timeouts throw from `withTimeout`. A failed discovery does not roll back a stop that already fired.
- Stale or missing quotes do not trigger stops.
- Halt blocks new shorts only. **Clear paper halt and rescan** clears the flag and runs another cycle. It does not restore equity.
- Overlapping cycles share a server-side promise chain in `cycle.server.ts`.
- No API key is required for the public market-data calls. Do not commit `.env`.

## 17. Deployment shape

`npm run dev` serves the app. `npm run build` runs the Vite/Nitro build and `scripts/migrate.mjs`. Environment is documented in `.env.example`. The process does not start a worker, a Redis instance, or a live-trading flag.

## Known limits

- Fills are paper. Delta demo order endpoints are not implemented.
- Sentiment is a 24h cross-section of eligible perpetuals, not a full advance/decline tape from another venue.
- Agent 5 needs candle history. A short history is `NO_TRADE`.
- The queue is not a blind replay. A queued symbol must be reconfirmed by a later cycle.
- LLM synthesis is intentionally absent so the desk cannot invent a lesson or a price.
