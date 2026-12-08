# STRKUSD read-only scanner

Windows PowerShell 5.1 utility for Delta Exchange India public market data. It is separate from the Shortline worker and cannot place orders.

Run from the repository root:

\`\`\`powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\strkusd-scanner.ps1
\`\`\`

No API key or .env file is required. Public GET endpoints only:
- /v2/tickers/{symbol}
- /v2/history/candles for 15m, 1h and 4h

The scanner:
- Uses the numeric ticker timestamp (microseconds in observed Delta responses), not the inconsistent ISO time field.
- Rejects ticker data older than 60 seconds by default.
- Sorts candles and excludes the currently forming candle.
- Requires at least 60 completed candles per timeframe.
- Calculates EMA 20, EMA 50, Wilder RSI 14 and latest volume versus the prior 20-candle average.
- Reports funding and OI as context only; one OI snapshot cannot identify whether longs or shorts opened positions.

Signals are SHORT WATCH, LONG WATCH or WAIT. A watch requires 4h/1h/15m alignment, a completed 15m break of the previous candle high/low, relative volume >= 1.2x and an RSI filter. These are screening rules, not a validated profitable strategy.

A watch is not an executable entry. The script does not calculate a position, submit an order or create an exchange stop. Independently confirm structure, spread, risk and current market conditions before considering a trade.

Do not deploy this PowerShell utility as a background service. It is for manual local diagnostics. The existing Shortline app/worker is the long-running server component; see ../deploy/OPERATIONS.md. Keep LIVE_TRADING_ENABLED=false during build, deployment and paper validation.
