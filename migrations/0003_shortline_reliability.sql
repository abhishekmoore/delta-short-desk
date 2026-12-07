create table if not exists desk_runtime (
  id text primary key,
  heartbeat_at timestamptz,
  last_management_at timestamptz,
  last_discovery_at timestamptz,
  last_ticker_at timestamptz,
  last_candle_at timestamptz,
  recovery_ok boolean not null default false,
  entries_blocked boolean not null default true,
  cycle_status text not null default 'starting',
  owner text,
  lease_until timestamptz,
  detail text
);

create unique index if not exists paper_position_one_open_symbol
  on paper_position (symbol)
  where state in ('OPEN', 'UNVERIFIED');
