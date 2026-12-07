# Shortline

Paper-only, seven-agent SHORT desk for the Delta Exchange perpetual universe.

The desk discovers contracts from Delta. It does not ship a watchlist, and it does not require BTC or ETH as a benchmark. Agents share one typed book. A separate risk engine can approve, shrink, queue, reject, or halt. No code path places an exchange order.

`LIVE_TRADING_ENABLED` is hard-locked to `false`.

## What you can do

Open the desk. It reads public Delta tickers, filters to eligible perpetuals, and runs one cycle:

1. Sentiment from the cross-section of eligible contracts.
2. Tokens that are weaker or stronger than that median.
3. Three investigation candidates, not simply the three biggest losers.
4. A trap audit that can select one name, reject all, or wait. Recorded token history changes the rank.
5. 15m / 1h / 4h structure on the selected name only.
6. A short proposal with a dynamic risk fraction.
7. Risk-engine veto, then a paper fill if approved.
8. Memory of what actually happened.

While a paper short is open, the next cycle still scans. Capacity and margin decide whether a new idea is opened, queued, or dropped.

## Local setup

```bash
git clone https://github.com/abhishekmoore/delta-short-desk.git
cd delta-short-desk
npm install
cp .env.example .env
npm run dev
```

The desk listens on port 8080. Health: `GET /api/health`.

```bash
npm test
npm run typecheck
npm run build
```

Postgres is optional. Without `DATABASE_URL` the app uses embedded PGLite and applies `migrations/0002_shortline.sql` itself. There is no Redis process.

## Safety

- Paper fills only. Positions are marked `exchangeConfirmed: false`.
- A requested `LIVE_TRADING_ENABLED=true` is recorded and ignored.
- If ticker data is missing, open stops are not evaluated against invented prices.
- Drawdown past 12% halts new shorts. Existing paper stops still run when quotes are fresh.

This is a research desk, not financial advice.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the module map.
