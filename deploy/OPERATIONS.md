# Shortline operations

Paper is the default. Nothing in this file arms live trading. No live order has been placed by the implementation itself.

## Private administrator

The laptop can leave admin variables unset. The VPS should set `SHORTLINE_REQUIRE_ADMIN=true` plus `SHORTLINE_ADMIN_EMAIL`, a 12-character password or `SHORTLINE_ADMIN_PASSWORD_HASH`, `BETTER_AUTH_SECRET`, and `BETTER_AUTH_URL`. None of those belong in a `VITE_` variable or in git. Sign-in is email and password for that one account. Public registration is refused. Google and X are not used for this mode. The cookie is HTTP-only, Secure, and SameSite=Lax, so the site needs TLS. A session lasts 12 hours and is not extended by activity. Failed sign-ins are limited to 5 per email and 40 overall in 15 minutes, in memory, so a restart clears the lock. `GET /api/health` stays unauthenticated and omits the worker owner, keys, and wallet.

`npm run admin:setup` applies the account. Process start does too. It does not arm a trial and it does not place an order.

## API key

Create a Delta Exchange India key with read and trade only. Do not enable withdrawals. Put it only in the environment, never in git:

```
DESK_LIVE_UNLOCK=I_UNDERSTAND_LIVE_RISK
DELTA_API_KEY=
DELTA_API_SECRET=
DELTA_API_BASE=https://api.india.delta.exchange
# Set to isolated only after manually confirming Isolated in Delta India UI
DELTA_MARGIN_MODE_MANUAL_CONFIRMATION=isolated
```

Live entries also require every `SHORTLINE_*` risk key. A missing key is a refusal. None of those keys has a default, and none of them turns live entries on by itself.

`LIVE_TRADING_ENABLED=true` does not enable orders. The dashboard phrase `ARM LIVE TRIAL` only reads the account. It stores the INR available balance and the INR wallet total. The account identity must match between `GET /v2/wallet/balances` and `GET /v2/users/trading_preferences`. Delta documents `GET /v2/sub_accounts` as listing sub-accounts of the parent; an empty list is valid for a main account with no sub-accounts. For a matching sub-account row, its API `margin_mode` is used. For a main account with an empty list, Delta does not document a read-only endpoint returning its own margin mode, so the operator must set `DELTA_MARGIN_MODE_MANUAL_CONFIRMATION=isolated` only after checking Isolated in the Delta India UI. This is a manual attestation, not an API verification; re-check and update it whenever margin mode is changed. The book must also be flat. It does not place an order and it does not call `PUT /v2/users/margin_mode`. Process start never arms a trial. The next worker cycle is the first moment an order can be sent, and only if the risk engine approved a short.

Position management does not wait for a new signal, and it does not wait for the wallet or margin endpoints. If public tickers, product specs, or the signal pipeline fail, the worker still reads exchange positions and stops. If the wallet or margin read fails, an already-open position is still reconciled; those reads are required only before a new entry. A position payload that is not a confirmed list is not treated as flat. A new entry is blocked until market data is back. A database outage disables new entries and paper fills. It does not abandon a short that this process has already confirmed. Startup does not clear an open position.

An order list is used only when every row identifies the order, product, side, state, size, and whether it is reduce-only or a stop. One unreadable row makes the whole book unknown. The desk then sends no replacement stop, no emergency close, and no new entry. A protective stop is confirmed only when the exchange lists it pending or open for the full size. A timeout is reconciled before any retry. If the stop is absent, the desk sends up to three reduce-only limit IOC buys, re-reading size before each one and widening the limit by 0% then 1% then 2%. It does not send a market order and it does not claim the position was liquidated. If size remains, the panel stays unprotected and asks for a human. That emergency close is not used during a database outage when the saved stop intent is missing or does not match the open short. KILL LIVE reads every open position from the exchange, not from the last audit row. RETURN TO PAPER is refused unless the book is a confirmed flat list, resting orders are a confirmed empty list, and no live execution or unresolved client order is in flight. An object, a missing result, a rejected read, or an unreadable row is not flat.

`desk_runtime.lease_epoch` fences the worker. Claiming a free lease, or taking it after the previous owner, increments the epoch. The same owner renews the same epoch. Run one cycle renews that lease before a post. ARM LIVE TRIAL, KILL LIVE, and RETURN TO PAPER take one database transaction: they lock the runtime row and the trial row, require a non-blank owner, an integer epoch, and a positive TTL, check that owner and epoch against the locked row, renew that lease, and write only the transition that still matches. There is no lease-free argument. A missing owner, a missing epoch, or a bad TTL fails closed and writes nothing. A stale process cannot overwrite a newer kill, release, or arm. A failed lease check rolls the transaction back and leaves the trial unchanged. The account probe and the exchange read stay outside that transaction, so the row lock is not held across the network. A loaded live trial with no in-memory epoch does not post. A null epoch is not ownership. A lost or unavailable lease sends nothing. If the lease claim itself throws, the cycle still runs so a database outage can manage a saved short, but a trial row that did load is not allowed to post until an epoch is held. The in-process queue does not stop a second OS process. The transaction does, for a second process that uses these transitions. A program that writes the table directly, or that already has the API keys, is outside that protocol. The management lock still covers the local token.

RETURN TO PAPER commits the database release and then writes `releasedAt` on the management token. It does not clear a saved short. If that token write fails, the database release stays, so a new live entry stays off. The token file is left unchanged: a saved short or an unresolved client order is not marked flat and is not deleted. The next loaded cycle keeps those fields when it copies the release onto the token, and the panel says the token was not updated. KILL LIVE commits `killed_at` first. If the token write then fails, the kill latch stays, no order is sent, and the saved position is not cleared. Management of an open short still runs because a kill is not a paper release.

Set `SHORTLINE_STATE_DIR` to a real directory owned by the service user, mode `0700`, not a symlink and not on NFS. The helper opens that directory once, checks owner and mode, flocks `management-token.lock`, and then reads and writes `management-token.json` with `openat` on that directory handle. The JSON file is not the lock. The helper does not chmod an existing lock or token into compliance. A symlink, the wrong owner, the wrong mode, or a replaced inode revokes management for the life of the process. It does not delete the lock or lock a replacement. The first open is still by path because this Node process has no `openat`; if the following stat does not match the directory handle, the process refuses the lock. After that, token IO uses the handle, not a later path lookup. This lock does not stop another program that already has the API keys. Without this directory, a database-up cycle refuses entry, stop, and flatten posts, and a database outage sends nothing.

During an outage the worker can still read the exchange while the lock is held. It may restore only the stop stored for that same trial, product, symbol, and short generation, and only for the size just read. That stop must come from the entry that opened this generation or from one strict covering stop for that product. A previous generation's price is not reused. `expiresAt` and the age of the last database read do not authorize an entry and do not stop that restore. An unknown position or order book is not flat and does not start a new short generation. A confirmed flat book clears the stop. The next confirmed short, including the same product, uses a new generation. A size change on the same open short keeps the generation. A missing or mismatched stop intent does not flatten. A client-order body of null, `{ result: null }` (what HTTP 404 becomes), a missing result, `success: false`, a malformed order, or a mismatched client id, product, or role is unavailable, not proof the order is gone. `NOT_FOUND` is only `{ success: true, result: { empty: true }, error: { code: "not_found" } }` with no order id and no product id. That explicit miss still does not clear an entry inflight and does not authorize a stop or flatten. The first cycle after the lock is acquired, or after the lease epoch changes, is read-only. An unresolved entry client order blocks every later post. The cycle that clears it sends no stop. An unresolved stop or flatten is not blindly retried. The panel says when the database is unavailable, the cycle is observe-only, a request is unresolved, protection is stale, or a human is required. A stale pass is not shown as current protection. If the audit row cannot be saved, the panel says so.

## One process

Laptop: run `npm run dev` only. That process serves the dashboard and is the only cycle executor. Do not also run `npm run desk:worker`.

VPS: run the systemd unit only. It starts `node .output/server/index.mjs` from `npm run build:vps`. That one process serves the dashboard, `GET /api/health`, and the worker. Do not also run `npm run dev` or `npm run desk:worker` on that machine.

`desk_runtime` holds a lease. A second process skips the cycle. The dashboard button **Run one cycle** uses the same server process. It is not a second bot.

The desk button **Check account** sends authenticated GETs only: wallet, `GET /v2/sub_accounts`, margined positions, open and pending orders, one live perpetual's product metadata, and that product's leverage. It also reads `GET /v2/users/trading_preferences` to cross-check the authenticated user ID. It does not call `GET /v2/profile`. It does not place or cancel orders and it does not change margin mode or leverage.

## Margin mode

`PUT /v2/users/margin_mode` changes the whole account (`isolated`, `portfolio`, or `cross`). This desk never calls it. `GET /v2/profile` is rejected for API keys after 19 August 2026 and is not called. Arming requires the wallet user ID to match `GET /v2/users/trading_preferences`. A matching sub-account row must report `isolated`; for a main account with an empty sub-account list, the explicit manual attestation above is required. Empty sub-account lists are not themselves errors and are never interpreted as proof of isolated mode. There must be no open position and no resting order.

## INR and loss

`SHORTLINE_INR_PER_USD` is the operator's conversion. It is not a live FX print. Live sizing does not import the guide example of 85. An INR wallet row is used as rupees. A USD-only row is converted only when that configured rate is present and no greater than 1000. It is not multiplied by a hardcoded 85. The two rows are not added. If the rate is missing, the USD row is refused.

The configured loss limit is not a wallet-balance drop and it is not a maximum loss. Realised trading loss is `max(0, −sum of described trading-ledger amounts)` since arm. Those types, from the India swagger descriptions, are `commission`, `funding`, `settlement`, `liquidation_fee`, `commission_rebate`, `trading_credits_paid`, `trading_fee_credits_paid_liquidation_fee`, and `fill_appropriation`. `cashflow` is only "Generic cash credit or debit on the wallet". `revert` does not name the transaction it reverses. Either one makes the guard unavailable. The amount is not counted as trading loss and it is not ignored. Deposits, withdrawals, transfers, bonuses, and the other specifically described non-trading types are external. They are not trading loss, but they must appear in the ledger. Any type that is not in the published enum, a non-numeric amount, a rejected page, or a book still paginated after 20 pages also makes the guard unavailable. A transaction is counted only when `asset_symbol` is the string of the selected INR wallet, or when it has no symbol and its `asset_id` equals that wallet's id. A missing wallet, a non-string `asset_symbol`, a different asset, or a USD-display wallet makes the guard unavailable. USD transaction amounts are not multiplied by the configured rate. New entries stop. The desk does not pretend the cap is active.

Open loss is `max(0, −signed_size × contract_value × (mark − entry) × configured INR per USD)`. Fees and funding are ledger rows, not a second copy inside that formula. Wallet `balance` is not added. It is a reconciliation check: the change in wallet total since arm must match the signed sum of every ledger row within 0.01 INR. If it does not, the balance may already include unrealized PnL, or a row is missing, so the guard is unavailable instead of double-counting. The one exception is an open mark loss that is already at or past the configured limit. That lower bound still starts the existing reduce-only exit (`source: open-mark`). Position `realized_pnl` and `unrealized_pnl` are not used. The swagger does not state their unit. They are not treated as zero.

The limit is the tighter of `SHORTLINE_DAILY_LOSS_INR` and armed available INR times `SHORTLINE_MAX_DRAWDOWN_FRAC`. Both are required. If either is missing, there is no flatten number and new entries are blocked. Reaching a measured limit blocks new entries and starts that reduce-only exit. A stop can gap, a close can be rejected, and an unreadable or truncated order book sends no close, so the loss can exceed the configured limit. Flat is claimed only after a fresh `GET /v2/positions` shows size 0. A POST body is not a close. A separate open-mark alert at `SHORTLINE_OPEN_MARK_ALERT_FRAC` of armed available INR does not force-close. Consecutive losing closes block the next entry. They do not flatten by themselves. A null close amount makes that streak unavailable.

## Which risk number applies

These ceilings were not raised. A missing key is not replaced with the ceiling. A value above the ceiling is refused, not clamped.

| Path | Control | Ceiling |
| --- | --- | --- |
| Live leverage | `SHORTLINE_LEVERAGE_CAP` | Integer 1 to 5. No silent default of 3. |
| Outage management | `SHORTLINE_OUTAGE_LEVERAGE_CAP` | Integer 1 to 2, and not above the live cap. If the policy is missing, outage management uses 2 and entries stay off. |
| Isolated margin | `SHORTLINE_MARGIN_FRACTION` | At most 5% of current available INR. |
| Reserve | `SHORTLINE_RESERVE_FRACTION` | At least 20% of available INR must remain, and the fraction must be below 1. |
| Per-trade planned loss | `SHORTLINE_PER_TRADE_RISK_FRAC` | At most 1.2% of armed available INR. |
| Daily loss | `SHORTLINE_DAILY_LOSS_INR` | Finite and above zero. No numeric default. |
| Drawdown | `SHORTLINE_MAX_DRAWDOWN_FRAC` | At most 12% of armed available INR. The flatten uses the tighter of this amount and the daily loss. |
| Open positions, live | `SHORTLINE_MAX_LIVE_POSITIONS` | Integer 1. A new entry is refused while any position is open. |
| Consecutive losses | `SHORTLINE_MAX_CONSECUTIVE_LOSSES` | Integer 1 to 3. Blocks entries only. |
| INR per USD | `SHORTLINE_INR_PER_USD` | Finite, above zero, and at most 1000. Not a live FX print. |
| Open-mark alert | `SHORTLINE_OPEN_MARK_ALERT_FRAC` | At most 3% of armed available. Does not force-close. |
| Paper book | `DEFAULT_CONFIG` | max leverage 3, max 2 positions, 40% margin utilisation, 1.2% per trade, 12% halt drawdown, $10,000 start. Not used to fill a missing live key. |
| Trial length | `TRIAL_MS` | One hour. Expiry blocks entries and still manages an open short. It does not flatten and it does not return to paper. |
| Kill | `KILL LIVE` | Entries off. Open shorts are reduce-only closed only after `GET /v2/positions` confirms size 0. |

## Health

`GET /api/health`. `liveTradingEnabled` is `resolveConfig().liveTradingEnabled`, which stays `false` even if `LIVE_TRADING_ENABLED=true`. `paper` is true only for paper execution. `liveMode` is `PAPER` or `LIVE`. `liveEntries` is true only inside an armed, unlocked, unkilled hour. A live mode with entries off always has a reason. `marketData` is the worker publication on `desk_runtime` (`down`, `connecting`, `live`, `stale`), not a second in-process socket. `live` requires a fresh tick. A publication older than 35 seconds is `down`. `lossGuard` is `unknown` in paper mode. `lossGuardEvaluation` is `not_evaluated_paper_mode` there, and the live ledger is not read. `entriesBlocked` and `runtimeEntriesBlocked` are the stored runtime flag. `liveEntryEligible` is false in paper mode and whenever market data is not a fresh live tick or the loss guard is not active. `ok: false` is HTTP 503. `commit` is set only when `SHORTLINE_COMMIT` is a 7–40 character hex SHA. Set that variable to the deployed git SHA. Do not print the env file. The payload does not include the worker owner, API keys, wallet balances, or the admin password.

## systemd

`deploy/shortline.service` runs `node .output/server/index.mjs`, restarts on failure, and reads `/etc/shortline.env`. Follow [CHECKLIST.md](CHECKLIST.md). Do not use `npm run build` for the VPS process. That preset is Vercel. The VPS build is `npm run build:vps`.

Logs must not contain the API secret. The live audit writer redacts keys whose names look like `api_key`, `secret`, `signature`, `password`, or `token`.

## Backup

Postgres:

```
pg_dump --format=custom --file=shortline-$(date -u +%Y%m%dT%H%M%SZ).dump "$DATABASE_URL"
```

PGLite, worker stopped:

```
tar -C /opt/shortline -czf shortline-pglite-$(date -u +%Y%m%dT%H%M%SZ).tar.gz data/pglite
```

Restore a Postgres dump with `pg_restore --clean --if-exists` into an empty database, then start one worker. On startup the worker manages open paper shorts before discovery, and a live trial reconciles exchange positions before any new entry.

Keep the dump off the VPS. Do not put `/etc/shortline.env` in the same archive as a world-readable dump.

## Kill

Type `KILL LIVE` on the desk. That latches the kill and, when the order book is readable, sends up to three reduce-only IOC buy limits. If the order book is unreadable or truncated, the pass reports `KILL LATCHED — CLOSE NOT SENT — ORDER BOOK UNREADABLE` and does not claim the short is flat or protected. The next cycle retries. The limit is the higher of 1% through the entry and the stored stop. It is not a market order. Status becomes `flattened` only after `GET /v2/positions?product_id=` shows size 0. If the short remains, status is `unprotected` and the banner stays up. The next cycle retries while the kill latch is on. Expiry alone does not flatten.

`RETURN TO PAPER` is refused while a short is open, while any resting order remains, while either book is unreadable, while a live pass is in flight, or while the hour has not been killed. After a flat kill, or after expiry with a flat book and an empty order list, it releases the trial and paper fills resume. There is no automatic fallback while the trial row is active.
