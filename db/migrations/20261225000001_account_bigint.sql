-- migrate:up

-- Account ids, and every column naming an account, become bigints: a smallint held 32767 accounts, and a brain
-- serving a developer's app makes one per end user. The policies, the view and the column defaults that name
-- these columns or viewer() are dropped while the types change, then made again exactly as they were.
drop policy memory_read on memory;
drop policy memory_write on memory;
drop policy event_read on event;
drop policy event_write on event;
drop view current_memory;
alter table memory alter column owner drop default;
alter table event alter column owner drop default;

alter table account alter column id type bigint;
alter table memory alter column owner type bigint, alter column author type bigint;
alter table event alter column owner type bigint;
alter table client_token alter column account type bigint;

drop function viewable(smallint);
drop function is_household(smallint);
drop function viewer();

create function viewer() returns bigint
language sql stable as $$
  select nullif(current_setting('openbrain.viewer', true), '')::bigint
$$;

create function is_household(owner bigint) returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = owner and a.kind = 'household')
$$;

create function viewable(owner bigint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and not viewer_is_agent()))
$$;

alter table memory alter column owner set default viewer();
alter table event alter column owner set default viewer();

create view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;

create policy memory_read on memory for select using (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and ('agent-readable' = any (tags) or author = viewer()))
);
create policy memory_write on memory for insert with check (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and kind = 'task' and supersedes is null)
);
create policy event_read on event for select using (owner = viewer());
create policy event_write on event for insert with check (owner = viewer());

-- migrate:down
-- Fails while an account id is past 32767, rather than losing it.
drop policy memory_read on memory;
drop policy memory_write on memory;
drop policy event_read on event;
drop policy event_write on event;
drop view current_memory;
alter table memory alter column owner drop default;
alter table event alter column owner drop default;

alter table account alter column id type smallint;
alter table memory alter column owner type smallint, alter column author type smallint;
alter table event alter column owner type smallint;
alter table client_token alter column account type smallint;

drop function viewable(bigint);
drop function is_household(bigint);
drop function viewer();

create function viewer() returns smallint
language sql stable as $$
  select nullif(current_setting('openbrain.viewer', true), '')::smallint
$$;

create function is_household(owner smallint) returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = owner and a.kind = 'household')
$$;

create function viewable(owner smallint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and not viewer_is_agent()))
$$;

alter table memory alter column owner set default viewer();
alter table event alter column owner set default viewer();

create view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;

create policy memory_read on memory for select using (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and ('agent-readable' = any (tags) or author = viewer()))
);
create policy memory_write on memory for insert with check (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and kind = 'task' and supersedes is null)
);
create policy event_read on event for select using (owner = viewer());
create policy event_write on event for insert with check (owner = viewer());
