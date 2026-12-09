# Shortline VPS checklist

Paper is the default. Installing and starting this service does not arm a trial and does not place an order. Arm only from the dashboard, after Check account, with the phrase `ARM LIVE TRIAL`.

One process only. The systemd unit runs the Node server. That process serves the dashboard, `GET /api/health`, and the only cycle executor. Do not also run `npm run dev` or `npm run desk:worker` on this machine.

## 0. Account, before any order

1. In the Delta Exchange India website, set the account margin mode to Isolated. The desk never calls `PUT /v2/users/margin_mode`. That call would change the whole account.
2. Create an API key on that same account. Enable read and trade only. Do not enable withdrawals.
3. `GET /v2/profile` is rejected for API keys after 19 August 2026. The desk does not call it. It reads `GET /v2/sub_accounts` and accepts the row whose `id` equals the wallet `user_id` only when `margin_mode` is exactly `isolated`. If that row is missing, arming is refused.
4. Flatten every position and cancel every resting order before arming. Arming is refused otherwise.
5. Balances are INR. `SHORTLINE_INR_PER_USD` is the operator's rate and is not a live FX print. There is no hardcoded 85 conversion on the live path. Position `realized_pnl` and `unrealized_pnl` do not state a unit, so they are not the loss input and they are not treated as zero. The loss limit is the tighter of `SHORTLINE_DAILY_LOSS_INR` and armed available times `SHORTLINE_MAX_DRAWDOWN_FRAC`. Both must be set. A missing key blocks new entries and does not invent a flatten number. Realised trading-ledger loss plus open mark loss is `signed size × contract value × (mark − entry) × the configured rate`. Wallet balance is a reconciliation check, not a second copy of that loss. An unknown transaction type, a transaction whose asset is missing or not the selected INR wallet, a ledger that does not match the balance, or a missing mark blocks new entries and reports the guard unavailable. A USD-display wallet is not a measured INR ledger. Reaching the configured limit starts the existing reduce-only exit. It is not a maximum loss: a stop can gap, a close can be rejected, and an unreadable book sends no close. Live leverage, margin, reserve, per-trade risk, position count, and consecutive losses come from the same policy and are refused above their ceilings. Outage management uses the configured outage cap, or 2 when the policy is missing, and does not open entries. See OPERATIONS.md. Do not raise these ceilings.

## 1. Host packages

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
node -v
sudo mkdir -p /opt/shortline /var/backups/shortline
sudo useradd --system --home /opt/shortline --shell /usr/sbin/nologin shortline || true
```

Use Postgres for an always-on book. PGLite under `/opt/shortline/data/pglite` is the supported single-disk alternative when `DATABASE_URL` is unset. Do not use a serverless host. The worker and the database file must stay on disk.

```bash
sudo apt-get install -y postgresql
sudo -u postgres psql -c "CREATE USER shortline WITH PASSWORD 'replace-this-password';"
sudo -u postgres psql -c "CREATE DATABASE shortline OWNER shortline;"
```

## 2. Code

```bash
sudo -u shortline git clone https://github.com/abhishekmoore/delta-short-desk.git /opt/shortline
sudo -u shortline bash -lc 'cd /opt/shortline && npm ci && npm run build:vps'
```

`npm run build:vps` builds a long-running Node server (`.output/server/index.mjs`). The default `npm run build` stays on the Vercel preset and is not the VPS process.

Confirm the entry exists:

```bash
test -f /opt/shortline/.output/server/index.mjs && echo server-ok
```

## 3. Environment

```bash
sudo install -m 0600 -o shortline -g shortline /dev/null /etc/shortline.env
sudo editor /etc/shortline.env
```

Put only this shape in the file. Replace the database password. Leave the API lines commented until Check account, and do not set them in git.

```bash
LIVE_TRADING_ENABLED=false
DESK_LIVE_UNLOCK=I_UNDERSTAND_LIVE_RISK
DELTA_API_BASE=https://api.india.delta.exchange
# Required before a live entry. Blank values block entries. They are not defaults.
# SHORTLINE_DAILY_LOSS_INR=
# SHORTLINE_PER_TRADE_RISK_FRAC=
# SHORTLINE_MAX_DRAWDOWN_FRAC=
# SHORTLINE_MARGIN_FRACTION=
# SHORTLINE_RESERVE_FRACTION=
# SHORTLINE_MAX_LIVE_POSITIONS=
# SHORTLINE_MAX_CONSECUTIVE_LOSSES=
# SHORTLINE_LEVERAGE_CAP=
# SHORTLINE_OUTAGE_LEVERAGE_CAP=
# SHORTLINE_INR_PER_USD=
# SHORTLINE_OPEN_MARK_ALERT_FRAC=
DESK_CYCLE_MS=60000
SLIPPAGE_BPS=5
DATABASE_URL=postgres://shortline:replace-this-password@127.0.0.1:5432/shortline
SHORTLINE_REQUIRE_ADMIN=true
SHORTLINE_ADMIN_EMAIL=you@example.com
SHORTLINE_ADMIN_PASSWORD=replace-with-12-plus-characters
BETTER_AUTH_SECRET=replace-with-32-plus-random-characters
BETTER_AUTH_URL=https://desk.example.com
# DELTA_API_KEY=
# DELTA_API_SECRET=
```

`LIVE_TRADING_ENABLED=true` does not enable orders. `DESK_LIVE_UNLOCK` does not arm a trial by itself. There is no startup arm.

Generate the secret on the VPS, not in git:

```bash
openssl rand -hex 32
```

The session cookie is `HttpOnly`, `Secure`, and `SameSite=Lax`. Browsers drop it on plain `http://` except localhost, so terminate TLS and set `BETTER_AUTH_URL` to that exact `https://` origin. There is no public registration and no Google or X login on this path.

To store a hash instead of the password, on the VPS:

```bash
sudo -u shortline bash -lc 'cd /opt/shortline && set -a && . /etc/shortline.env && set +a && npm run admin:hash'
```

Put the printed line in `SHORTLINE_ADMIN_PASSWORD_HASH` and remove `SHORTLINE_ADMIN_PASSWORD`. Then:

```bash
sudo -u shortline bash -lc 'cd /opt/shortline && set -a && . /etc/shortline.env && set +a && npm run admin:setup'
```

Restart the service after any auth env change. The process also creates the one administrator on startup, in one transaction that only touches the auth tables `user`, `session`, and `account`. It does not update the paper book, trials, audits, or positions. A restart with the same password hash does not rewrite the account and does not sign the administrator out. A different hash replaces the credential and deletes only that administrator's sessions. Any other auth user is removed. If `SHORTLINE_REQUIRE_ADMIN=true` and the account settings are incomplete, or `BETTER_AUTH_URL` is not `https://`, the dashboard and live controls stay locked and `GET /api/health` returns 503 without the password or the database URL.

## 3b. Existing VPS upgrade

Do not drop or recreate the database. Migrations `0002` through `0005` are already recorded and are not run again. `0001_auth.sql` only creates the Better Auth tables with `IF NOT EXISTS`.

```bash
sudo -u shortline bash -lc 'cd /opt/shortline && git pull && set -a && . /etc/shortline.env && set +a && npm ci && npm run build:vps'
```

`npm run build:vps` runs the migrator when `DATABASE_URL` is set. Process start runs the same pending-file check again, so a forgotten export still applies `0001_auth.sql` once. Already recorded files are skipped.

Put Nginx on 443 and keep Node on `127.0.0.1:8080`. `BETTER_AUTH_URL` must be that public origin with no path, for example `https://desk.example.com`. The app sets `Secure` on the cookie itself, so the hop from Nginx to Node can stay HTTP.

```nginx
server {
  listen 443 ssl;
  server_name desk.example.com;
  ssl_certificate     /etc/ssl/desk/fullchain.pem;
  ssl_certificate_key /etc/ssl/desk/privkey.pem;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
}
```

Do not publish port 8080. A browser will store the `__Host-` cookie only for that exact HTTPS host.

```bash
sudo chown root:shortline /etc/shortline.env
sudo chmod 0640 /etc/shortline.env
```

The unit reads it as the `shortline` user, so the group is `shortline` and the mode is `0640`. It must not be world-readable.

## 4. systemd

```bash
sudo cp /opt/shortline/deploy/shortline.service /etc/systemd/system/shortline.service
command -v node
```

If `command -v node` is not `/usr/bin/node`, change `ExecStart=` in the unit to that path. Do not add keys to the unit.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now shortline
sudo systemctl status shortline --no-pager
curl -sf http://127.0.0.1:8080/api/health
```

`liveTradingEnabled` in that JSON stays `false`. `liveMode` is `PAPER` until a person arms a trial. `ok: false` is HTTP 503.

Open `http://<vps>:8080/` for the dashboard. Restrict the port to your IP. Do not expose it to the world without a firewall.

```bash
sudo ufw allow from <your-ip> to any port 8080 proto tcp
```

## 5. Before a live trial

On the dashboard, press **Check account**. It sends GETs only: wallet, sub-accounts, margined positions, open and pending orders, one product, and that product's leverage. It does not place, cancel, or change margin mode or leverage.

Arm only when the note says the account is suitable: India host, Isolated, no position, no resting order, and a readable INR available balance. Type `ARM LIVE TRIAL`. That still places no order. The next cycle can place one only if the seven agents propose a short and the risk engine approves it.

Type `KILL LIVE` to latch the kill. The desk sends up to three reduce-only IOC buy limits and retries on the next cycles until `GET /v2/positions?product_id=` shows size 0. Until then the banner stays `UNPROTECTED`. Expiry stops new entries and does not flatten.

## 6. Backup and restore

Postgres, from a trusted shell:

```bash
sudo -u shortline pg_dump --format=custom --file=/var/backups/shortline/shortline-$(date -u +%Y%m%dT%H%M%SZ).dump "$DATABASE_URL"
```

Do not put `/etc/shortline.env` in that dump's directory if the directory is readable by other users. Copy the dump off the VPS.

Restore into an empty database, then start the one service:

```bash
sudo systemctl stop shortline
sudo -u shortline pg_restore --clean --if-exists --dbname=shortline /var/backups/shortline/<file>.dump
sudo systemctl start shortline
```

PGLite, only when `DATABASE_URL` is unset. Stop the service first:

```bash
sudo systemctl stop shortline
sudo -u shortline tar -C /opt/shortline -czf /var/backups/shortline/pglite-$(date -u +%Y%m%dT%H%M%SZ).tar.gz data/pglite
sudo systemctl start shortline
```

Restore:

```bash
sudo systemctl stop shortline
sudo -u shortline tar -C /opt/shortline -xzf /var/backups/shortline/<file>.tar.gz
sudo systemctl start shortline
```

After every start the worker's first phase is management, then discovery. A live trial reconciles the exchange book before any new entry. A restart does not create a trial.

## 7. Logs

```bash
sudo journalctl -u shortline -n 100 --no-pager
```

Logs must not contain the API secret. The audit writer redacts key names that look like `api_key`, `secret`, `signature`, `password`, or `token`.

## 8. Update

```bash
sudo systemctl stop shortline
sudo -u shortline bash -lc 'cd /opt/shortline && git pull && npm ci && npm run build:vps'
sudo systemctl start shortline
curl -sf http://127.0.0.1:8080/api/health
```

Pull does not arm a trial. An already-armed trial row is still there until it expires, is killed, or you type `RETURN TO PAPER` after the book is flat.
