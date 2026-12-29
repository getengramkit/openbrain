-- migrate:up

-- Last line of defence against credentials, for writers that bypass the app.
-- The app's scanner (src/secrets.ts) is broader; this only holds patterns with no false positives.
create function contains_secret(t text) returns boolean
language sql immutable parallel safe as $$
  select t ~ '-----BEGIN [A-Z0-9 ]*PRIVATE KEY'
      or t ~ '(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22})'
      or t ~ '\m(AKIA|ASIA)[0-9A-Z]{16}\M'
      or t ~ 'sk-ant-[A-Za-z0-9_-]{20}'
$$;

create table memory (
  id          uuid primary key default uuidv7(),
  created_at  timestamptz not null default now(),
  title       text not null check (length(title) between 1 and 200),
  content     text not null check (length(content) between 1 and 20000),
  kind        text not null check (kind ~ '^[a-z][a-z0-9_-]{0,31}$'),
  tags        text[] not null default '{}',
  source      text not null check (length(source) between 1 and 100),
  -- Superseding is the only way to change a memory. Unique: each memory is replaced at most once,
  -- so every memory's history is a single line.
  supersedes  uuid unique references memory (id),
  metadata    jsonb not null default '{}' check (jsonb_typeof(metadata) = 'object'),
  search      tsvector generated always as (
                setweight(to_tsvector('english', title), 'A') ||
                setweight(to_tsvector('english', content), 'B')
              ) stored,
  constraint memory_not_self_superseding check (supersedes <> id),
  constraint memory_retraction_supersedes check (kind <> 'retraction' or supersedes is not null),
  constraint memory_no_secrets check (
    not contains_secret(title || ' ' || content || ' ' || array_to_string(tags, ' ') || ' ' || metadata::text)
  )
);

create index memory_search_idx on memory using gin (search);
create index memory_tags_idx on memory using gin (tags);
create index memory_created_at_idx on memory (created_at desc);

create function reject_memory_change() returns trigger
language plpgsql as $$
begin
  raise exception 'memories are immutable: % is not allowed, supersede the memory instead', tg_op;
end
$$;

create trigger memory_immutable before update or delete on memory
  for each row execute function reject_memory_change();
create trigger memory_no_truncate before truncate on memory
  for each statement execute function reject_memory_change();

-- What is true now: memories nothing has superseded, minus retraction markers.
create view current_memory as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);

revoke all on memory, current_memory from public;
grant select, insert on memory to openbrain_app;
grant select on current_memory to openbrain_app;

-- migrate:down
drop view current_memory;
drop table memory;
drop function reject_memory_change();
drop function contains_secret(text);
