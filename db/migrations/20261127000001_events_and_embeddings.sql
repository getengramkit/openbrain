-- migrate:up

create extension if not exists vector;

-- Usage log for the metrics page: agent tool calls, Claude Code skill use, captures.
-- Append-only like memories; the app role cannot change or remove rows.
create table event (
  id           bigint generated always as identity primary key,
  occurred_at  timestamptz not null default now(),
  kind         text not null check (kind ~ '^[a-z][a-z0-9_-]{0,31}$'),
  name         text not null check (length(name) between 1 and 200),
  source       text not null check (length(source) between 1 and 100),
  -- Set by importers so re-running them does not double count.
  key          text unique check (length(key) <= 300),
  detail       jsonb not null default '{}' check (jsonb_typeof(detail) = 'object')
);

create index event_kind_time_idx on event (kind, occurred_at desc);

revoke all on event from public;
grant select, insert on event to openbrain_app;

-- Derived data, rebuilt whenever the embedding model changes, so unlike memory it can be deleted.
-- One row per memory per model; vectors have no fixed size so models can be swapped.
create table memory_embedding (
  memory_id   uuid not null references memory (id),
  model       text not null,
  embedding   vector not null,
  created_at  timestamptz not null default now(),
  primary key (memory_id, model)
);

revoke all on memory_embedding from public;
grant select, insert, delete on memory_embedding to openbrain_app;

-- migrate:down
drop table memory_embedding;
drop table event;
drop extension vector;
