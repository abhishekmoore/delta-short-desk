# Shortline

Seven-agent SHORT desk for Delta Exchange India perpetual futures.

Paper is the default. `LIVE_TRADING_ENABLED` is hard-locked to `false` in `resolveConfig`. A requested `true` is recorded on the view and ignored. Live orders are a separate adapter. They stay off until three things are true at once: `DESK_LIVE_UNLOCK=I_UNDERSTAND_LIVE_RISK`, read-and-trade API keys in the environment, and a manual `ARM LIVE TRIAL` confirmation. That arm lasts 60 minutes. It does not place an order by itself.

The public Delta India catalog checked on 2026-12-07 listed 251 live perpetuals, all vanilla and all USD-settled. There was no INR-settled futures symbol. Margin in rupees uses Delta India's fixed platform rate of 1 USD = 85 INR. BTC and ETH spot crosses are not used. USD settlement on the India host is the verified exception.

## What the desk does

The browser is a monitor. The engine is a server-side worker.

1. On startup the worker loads the paper book and manages open shorts before it looks for a new entry.
2. Sentiment, rotation, a top-three scan, a trap audit, and (only after one selection) 15m/1h/4h structure.
3. Agent 6 proposes a short. Planned loss is one number: price risk from entry to stop, entry fee, exit fee on the stop notional, and a configured slippage debit on both sides.
4. The risk engine repeats that same formula. It will not replace it with price-only risk. It also enforces one open short per symbol, position capacity, margin, the contract leverage cap, the contract size limit, and the portfolio ceiling.
5. A paper fill, if approved, is not an exchange order. `exchangeConfirmed` stays `false`.
6. Agent 7 stores only events this process recorded: evaluations, rejections, selections, partial covers, and closes.

Open shorts are managed from fresh tickers even when the discovery universe is thin, the spread is wide, or discovery throws. A missing or stale quote becomes `UNVERIFIED`. The desk does not invent a price and does not claim the stop filled.

## Run it

```bash
git clone https://github.com/abhishekmoore/delta-short-desk.git
cd delta-short-desk
npm install
cp .env.example .env
npm run dev
```

`npm run dev` is the only laptop command. It serves the dashboard and starts the one worker in that same process. Do not also run `npm run desk:worker` on the laptop. Close the browser and the worker keeps cycling. On a VPS, systemd runs `node .output/server/index.mjs` from `npm run build:vps` and nothing else. That one process is the dashboard, the health check, and the worker. Deployment does not arm a trial.

Manual controls on the desk:

- The page polls a saved snapshot. It does not schedule the bot.
- **Run one cycle** asks the server for one full pass. It is optional.

Health: `GET /api/health`. `ok: false` returns HTTP 503. `liveTradingEnabled` in that payload is always `false`. The payload does not include the worker owner, API keys, wallet balances, or the admin password.

## Private administrator

Leave the admin variables unset for local paper use. The desk stays open, `VITE_AUTH_ENABLED` stays `false`, and the shared Grok broker is not used.

On a VPS, set `SHORTLINE_REQUIRE_ADMIN=true`, `SHORTLINE_ADMIN_EMAIL`, `SHORTLINE_ADMIN_PASSWORD` (or `SHORTLINE_ADMIN_PASSWORD_HASH` from `npm run admin:hash`), `BETTER_AUTH_SECRET` (at least 32 characters), and `BETTER_AUTH_URL` to the public `https://` origin. Put them only in the server environment. Do not prefix them with `VITE_`. `npm run admin:setup` creates the one account. Startup does the same and removes any other user. There is no public registration. The session cookie is HTTP-only, Secure, and SameSite=Lax, and it expires 12 hours after sign-in. Five failed sign-ins for that email, or forty across all emails, lock the login for 15 minutes. `GET /api/health` stays public and does not return secrets.

```bash
npm test
npm run typecheck
npm run lint
npm run build
```

## Worker

| Mode | Command | When |
|---|---|---|
| With the app | `npm run dev` | Laptop and preview. One process: dashboard plus the only cycle executor. |
| VPS | `npm run build:vps`, then `node .output/server/index.mjs` | Dashboard, `/api/health`, and the only worker. Do not also run `desk:worker`. |
| Headless loop | `npm run desk:worker` | Only when no `npm run dev` and no VPS server is running against the same database. |

`DESK_CYCLE_MS` is the interval (minimum 15000, default 60000). The first pass is management only. Discovery starts after that pass resolves. Cycles share one in-process promise chain, so a slow pass is not overlapped by the next tick.

A database lease (`desk_runtime.owner`, `lease_until`) makes a second OS process skip the cycle. This is single-instance locking. It is not a multi-node scheduler. Do not run two workers against one book. The live adapter uses that same lease: only the process that owns the cycle can send an order.

VPS install, backups, and the live arming steps are in [deploy/OPERATIONS.md](deploy/OPERATIONS.md).

Shutdown releases the lease on `SIGINT` / `SIGTERM`. It does not exit the web process.

## Database

Use Postgres for any paper book you need after a restart or on another machine. Set `DATABASE_URL`. Migrations run from `npm run db:migrate` and from `npm run build`.

Without `DATABASE_URL`, local development uses PGLite on disk:

- directory: `PGLITE_DATA_DIR`, or `data/pglite` under the working directory
- not an in-memory database
- `data/` is gitignored

`saveCycle` writes the account, positions, queue, token memory, reports, snapshot, and worker runtime in one transaction. A crash cannot commit cash without the matching position row. The partial unique index `paper_position_one_open_symbol` allows at most one `OPEN` or `UNVERIFIED` row per symbol.

Recovery, every process start:

1. Load the account, open and closed positions, queue, and token memory.
2. If that load throws, new entries stay blocked and the worker does not invent a fresh $10,000 book over the failed read.
3. Run a management pass for open shorts.
4. Only then enable discovery and new proposals.

## Costs

`allInCost` in `src/lib/desk/costs.ts` is the only planned-loss formula.

```text
price risk = |stop - entry| * qty * contractValue
planned loss = price risk + entry fee + exit fee on the stop notional
             + slippage bps on the entry notional + slippage bps on the stop notional
```

`SLIPPAGE_BPS` defaults to 5 per side. It is a configured cash debit, not a measured impact model. Bid/ask fills are separate: the short sells the bid, and a stop covers at the worse of the stop and the ask.

A partial cover allocates the remaining entry fee and entry slippage in proportion to the quantity closed, charges the exit fee once, and reduces those remaining buckets. A later slice does not pay the previous exit fee again. After the short is flat, cash equals starting cash plus realised P&L (realised P&L is net of fees and slippage).

## Contract specs

Product data comes from `GET /v2/products?contract_types=perpetual_futures&states=live`, cached for 10 minutes. Only vanilla perpetuals quoted and settled in USD or USDT, with a positive contract value and tick size, are tradable. Inverse and other notionals are excluded until a P&L formula exists for them.

Entry is tick-floored. Stop is tick-ceiled. Targets are tick-floored. Leverage cannot exceed `min(desk max, floor(1 / initial_margin))`. A missing initial margin caps leverage at 1. Position size limit and minimum order size are enforced. BTCUSD (`contract_value` 0.001, `tick_size` 0.5, `initial_margin` 0.5) is a test fixture for that math, not a hardcoded target.

## Portfolio and queue

Open planned loss is the arithmetic sum of stored all-in figures. There is no correlation feed, so names are treated as if they move together. `maxPortfolioRiskFrac` (default 2.4% of equity) is the ceiling. A trade that passes on its own is still queued or rejected when the sum would break the ceiling.

A stale or expired queue row is dropped even if it is the head. Another name is not stuck behind it. A queued symbol is opened only when this cycle's proposal is `ENTER_SHORT` for that same symbol and the risk engine approves the fresh prices. Stored queue prices are not replayed.

## Safety

- Paper fills only.
- Drawdown of 12% versus peak equity halts new shorts. Existing paper stops still run when the quote is fresh.
- Discovery failure blocks new entries. It does not by itself set `account.halted`.
- `/api/health` fails when the heartbeat or the last management pass is older than 2.5 cycle intervals, any open short is `UNVERIFIED`, recovery has not completed, or the database read throws.
- No API key is required for public market data. Do not commit `.env`.

## Known limits

- Fills are paper. Delta demo and live order endpoints are not implemented.
- A Vercel serverless instance will not keep the worker or a local PGLite file alive. Unattended paper needs a long-running Node process (`npm run dev` or `npm run desk:worker`) and `DATABASE_URL` if the disk does not persist.
- The worker lease is one active process, not a multi-instance cluster.
- Slippage is a flat basis-point assumption.
- Portfolio risk does not estimate correlation. The sum assumes the stops can be hit together.
- Agent 5 needs candle history. A short history is `NO_TRADE`.
- Sentiment is the 24h cross-section of eligible perpetuals, not another venue's breadth tape.
- No LLM writes a price, a lesson, or a memory note.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map.

## STRKUSD read-only scanner

A Windows PowerShell 5.1 utility is available at `scripts/strkusd-scanner.ps1`. From the repository root, run:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\strkusd-scanner.ps1
```

It reads public Delta Exchange India ticker and completed 15m/1h/4h candles, validates ticker freshness, and reports `SHORT WATCH`, `LONG WATCH`, or `WAIT`. It does not use API keys or place orders. See [`scripts/STRKUSD-SCANNER.md`](scripts/STRKUSD-SCANNER.md). This local diagnostic script is not the VPS worker and should not be installed as a server service.
