create table if not exists desk_snapshot (
  id text primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists paper_account (
  id text primary key,
  cash double precision not null,
  realized_pnl double precision not null,
  peak_equity double precision not null,
  halted boolean not null default false,
  halt_reason text,
  fees_paid double precision not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists paper_position (
  id text primary key,
  symbol text not null,
  state text not null,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists token_memory (
  symbol text primary key,
  payload jsonb not null,
  updated_at timestamptz not null default now()
);

create table if not exists trade_queue (
  id text primary key,
  symbol text not null,
  status text not null,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists audit_event (
  id text primary key,
  kind text not null,
  symbol text,
  payload jsonb not null,
  created_at timestamptz not null default now()
);

create table if not exists agent_report (
  id text primary key,
  cycle_at timestamptz not null,
  agent text not null,
  payload jsonb not null
);

create index if not exists paper_position_symbol_idx on paper_position (symbol);
create index if not exists audit_event_created_idx on audit_event (created_at);
