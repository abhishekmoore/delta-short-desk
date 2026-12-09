alter table desk_runtime add column if not exists market_state text;
alter table desk_runtime add column if not exists market_tick_at timestamptz;
alter table desk_runtime add column if not exists market_error text;
alter table desk_runtime add column if not exists market_reported_at timestamptz;
