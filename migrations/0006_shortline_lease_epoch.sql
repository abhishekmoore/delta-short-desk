alter table desk_runtime add column if not exists lease_epoch bigint not null default 0;
