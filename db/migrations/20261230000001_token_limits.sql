-- migrate:up

-- Limits on what one tool's token reaches, inside what its person may do: the spaces named, each with read, tasks
-- (read, and add new tasks) or write access. They belong to the tool (an account's client), so a new token for it
-- keeps them. A tool with no client_limit row reaches all its person does; one with a row reaches only the spaces in
-- client_access, so a space deleted from under it leaves it with less, never more. The app reads limits to apply
-- them; only the owner role (scripts/account.ts) sets them.
create table client_limit (
  account     bigint not null references account (id) on delete cascade,
  client      text not null check (client ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  created_at  timestamptz not null default now(),
  primary key (account, client)
);

create table client_access (
  account  bigint not null,
  client   text not null,
  -- Null is the signed-in account's own space. Open WebUI's one token acts as whoever is chatting, so it is theirs.
  space    bigint references account (id) on delete cascade,
  access   text not null check (access in ('read', 'tasks', 'write')),
  foreign key (account, client) references client_limit (account, client) on delete cascade,
  unique nulls not distinct (account, client, space)
);

revoke all on client_limit, client_access from public;
grant select on client_limit, client_access to openbrain_app;

-- The token that signed the request in, by its hash. The app sets it with the viewer, for each request's transaction.
create function token_limited() returns boolean
language sql stable as $$
  select exists (
    select 1 from client_token t join client_limit l on l.account = t.account and l.client = t.client
    where t.token_hash = nullif(current_setting('openbrain.token', true), ''))
$$;

-- A limited token's access to a space, or null when it has none.
create function token_access(space bigint) returns text
language sql stable as $$
  select a.access from client_token t join client_access a on a.account = t.account and a.client = t.client
  where t.token_hash = nullif(current_setting('openbrain.token', true), '')
    and (a.space = $1 or (a.space is null and $1 = viewer()))
$$;

-- Restrictive, so they only narrow what the policies above them allow. The subquery is asked once per statement.
create policy memory_token_read on memory as restrictive for select using (
  not (select token_limited()) or token_access(owner) is not null
);
create policy memory_token_write on memory as restrictive for insert with check (
  not (select token_limited())
  or token_access(owner) = 'write'
  or (token_access(owner) = 'tasks' and kind = 'task' and supersedes is null)
);

-- A limited token makes and manages no spaces, whatever its person manages. Triggers, so this holds inside the space
-- functions too, which run as the owner.
create function refuse_limited_token() returns trigger
language plpgsql as $$
begin
  if token_limited() then
    raise exception 'this tool''s token is limited to certain spaces, and can''t make or manage them' using errcode = 'insufficient_privilege';
  end if;
  return null;
end
$$;
create trigger account_limited_token before insert or update or delete on account
  for each statement execute function refuse_limited_token();
create trigger space_member_limited_token before insert or update or delete on space_member
  for each statement execute function refuse_limited_token();

-- my_spaces() lists only the spaces a limited token reaches, and none as one it can manage.
create or replace function my_spaces()
returns table (name text, label text, kind text, role text, manager text, members text[], archived boolean, can_manage boolean, memories int)
language sql stable security definer set search_path = pg_catalog, public as $$
  select * from (
    select a.name, null::text, 'personal', 'own', null::text, array[a.name], false, false,
           (select count(*)::int from current_memory m where m.owner = a.id)
    from account a where a.id = viewer() and (not token_limited() or token_access(a.id) is not null)
    union all
    select s.name, s.label, s.kind,
           case when s.manager = viewer() then 'manager' when is_member(s.id) then 'member' else 'admin' end,
           (select m.name from account m where m.id = s.manager),
           array(select p.name from space_member sm join account p on p.id = sm.member where sm.space = s.id order by p.name collate "C"),
           s.archived_at is not null,
           manages_space(s.id) and not token_limited(),
           case when is_member(s.id) then (select count(*)::int from current_memory m where m.owner = s.id) end
    from account s
    where s.kind in ('household', 'space') and (is_member(s.id) or manages_space(s.id))
      and (not token_limited() or token_access(s.id) is not null)
  ) spaces (name, label, kind, role, manager, members, archived, can_manage, memories)
  order by role = 'own' desc, name collate "C"
$$;

-- migrate:down
-- Afterwards every token reaches all its person does, so this fails while a tool is limited; clear its limits first.
do $$
begin
  if exists (select 1 from client_limit) then
    raise exception 'a tool''s token is limited, and would reach every space again';
  end if;
end
$$;

create or replace function my_spaces()
returns table (name text, label text, kind text, role text, manager text, members text[], archived boolean, can_manage boolean, memories int)
language sql stable security definer set search_path = pg_catalog, public as $$
  select * from (
    select a.name, null::text, 'personal', 'own', null::text, array[a.name], false, false,
           (select count(*)::int from current_memory m where m.owner = a.id)
    from account a where a.id = viewer()
    union all
    select s.name, s.label, s.kind,
           case when s.manager = viewer() then 'manager' when is_member(s.id) then 'member' else 'admin' end,
           (select m.name from account m where m.id = s.manager),
           array(select p.name from space_member sm join account p on p.id = sm.member where sm.space = s.id order by p.name collate "C"),
           s.archived_at is not null,
           manages_space(s.id),
           case when is_member(s.id) then (select count(*)::int from current_memory m where m.owner = s.id) end
    from account s
    where s.kind in ('household', 'space') and (is_member(s.id) or manages_space(s.id))
  ) spaces (name, label, kind, role, manager, members, archived, can_manage, memories)
  order by role = 'own' desc, name collate "C"
$$;
drop trigger space_member_limited_token on space_member;
drop trigger account_limited_token on account;
drop function refuse_limited_token();
drop policy memory_token_write on memory;
drop policy memory_token_read on memory;
drop function token_access(bigint);
drop function token_limited();
drop table client_access;
drop table client_limit;
