-- migrate:up

-- The people who use this brain. Every memory and usage event belongs to one account; a household
-- account is read and written by every person. The app role reads accounts to sign requests in;
-- only the owner role (scripts/account.ts) creates or changes them.
create table account (
  id             smallint primary key,
  name           text not null unique check (name ~ '^[a-z][a-z0-9_-]{0,31}$'),
  kind           text not null default 'person' check (kind in ('person', 'household')),
  token_hash     text unique check (token_hash ~ '^[0-9a-f]{64}$'),
  password_hash  text,
  created_at     timestamptz not null default now()
);

-- Everything stored before accounts existed belongs to the first person; scripts/account.ts renames it.
insert into account (id, name, kind) values (1, 'owner', 'person'), (2, 'household', 'household');

revoke all on account from public;
grant select on account to openbrain_app;

-- Who is asking. The app sets it for each request's transaction:
--   select set_config('openbrain.viewer', '<account id>', true)
create function viewer() returns smallint
language sql stable as $$
  select nullif(current_setting('openbrain.viewer', true), '')::smallint
$$;

-- An account's rows are open to the viewer when they are the viewer's own or a household's.
create function viewable(owner smallint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or exists (select 1 from account a where a.id = owner and a.kind = 'household'))
$$;

alter table memory add column owner smallint not null default 1 references account (id);
alter table memory alter column owner set default viewer();
create index memory_owner_idx on memory (owner);

-- A new version of a memory stays where the memory lives, so a household memory superseded by one
-- person is still the household's. The lookup runs as the writer, so an unseen memory finds no owner.
create function inherit_superseded_owner() returns trigger
language plpgsql as $$
begin
  if new.supersedes is not null then
    new.owner := (select owner from memory where id = new.supersedes);
  end if;
  return new;
end
$$;
create trigger memory_inherit_owner before insert on memory
  for each row execute function inherit_superseded_owner();

alter table memory enable row level security;
create policy memory_read on memory for select using (viewable(owner));
create policy memory_write on memory for insert with check (viewable(owner));

-- A view runs as its owner unless told otherwise, which would skip the policies above.
create or replace view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);

alter table memory_embedding enable row level security;
create policy embedding_read on memory_embedding for select using (exists (select 1 from memory m where m.id = memory_id));
create policy embedding_write on memory_embedding for insert with check (exists (select 1 from memory m where m.id = memory_id));
create policy embedding_delete on memory_embedding for delete using (exists (select 1 from memory m where m.id = memory_id));

alter table event add column owner smallint not null default 1 references account (id);
alter table event alter column owner set default viewer();
alter table event enable row level security;
create policy event_read on event for select using (owner = viewer());
create policy event_write on event for insert with check (owner = viewer());

-- migrate:down
drop policy event_write on event;
drop policy event_read on event;
alter table event disable row level security;
alter table event drop column owner;
drop policy embedding_delete on memory_embedding;
drop policy embedding_write on memory_embedding;
drop policy embedding_read on memory_embedding;
alter table memory_embedding disable row level security;
drop view current_memory;
drop policy memory_write on memory;
drop policy memory_read on memory;
alter table memory disable row level security;
drop trigger memory_inherit_owner on memory;
drop function inherit_superseded_owner();
alter table memory drop column owner;
create view current_memory as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;
drop function viewable(smallint);
drop function viewer();
drop table account;
