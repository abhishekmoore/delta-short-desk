create table if not exists live_trial (
  id text primary key,
  armed_at timestamptz not null,
  expires_at timestamptz not null,
  killed_at timestamptz,
  released_at timestamptz,
  armed_available_inr numeric not null default 0,
  armed_total_inr numeric
);

create table if not exists live_audit (
  id text primary key,
  at timestamptz not null,
  kind text not null,
  payload jsonb not null
);
