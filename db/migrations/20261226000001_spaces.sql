-- migrate:up

-- Shared spaces. A person makes one (an account of kind space) with a name, a label and members chosen from the
-- brain's people, and manages it: relabels it, adds and removes members, archives it, or deletes it while it holds no
-- memories. The brain owner manages every space. A space with only its maker in it is a private space, for a project.
-- The household is a shared space too, every person is in it, and a new person joins it; it keeps its name, so the
-- clients and file_task that say "household" go on working, and it is never archived or deleted.
--
-- A space's memories are open to its members only: agents, apps and end users are never members. In a shared space a
-- memory is superseded or retracted only by someone who wrote a version of it, the space's manager or the brain owner;
-- in a person's own space, only by that person. A member who is removed stops seeing the space, and what they wrote
-- there stays in it. The app role reads spaces and memberships, and changes them only through the functions below.
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household', 'space', 'agent', 'app', 'end_user'));

alter table account
  add column label text check (label is null or length(label) between 1 and 100),
  -- The person who made the space, and manages it. A household has none: the brain owner manages it.
  add column manager bigint references account (id),
  -- An archived space is read-only: its members still read it, and no one writes to it.
  add column archived_at timestamptz,
  -- The person who runs this brain (the first person), who manages every space.
  add column owns_brain boolean not null default false;

update account set label = initcap(translate(name, '-_', '  ')) where kind = 'household';
update account set owns_brain = true where id = (select min(id) from account where kind = 'person');

alter table account
  add constraint account_space_fields check (
    case when kind in ('household', 'space') then label is not null else label is null and archived_at is null end),
  add constraint account_space_manager check ((kind = 'space') = (manager is not null)),
  add constraint account_household_kept check (kind <> 'household' or archived_at is null),
  add constraint account_space_no_login check (kind <> 'space' or (token_hash is null and password_hash is null)),
  add constraint account_brain_owner_person check (not owns_brain or kind = 'person');
create unique index account_one_brain_owner on account (owns_brain) where owns_brain;

create table space_member (
  space     bigint not null references account (id) on delete cascade,
  member    bigint not null references account (id) on delete cascade,
  added_at  timestamptz not null default now(),
  primary key (space, member)
);
create index space_member_member_idx on space_member (member, space);

-- Only people are members, and only of shared spaces.
create function check_space_member() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from account a where a.id = new.space and a.kind in ('household', 'space')) then
    raise exception 'account % is not a shared space', new.space using errcode = 'check_violation';
  end if;
  if not exists (select 1 from account a where a.id = new.member and a.kind = 'person') then
    raise exception 'only people are members of shared spaces' using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger space_member_kinds before insert or update on space_member
  for each row execute function check_space_member();

-- Every person is in every household, as before: the people there now, and from here on a new person joins the
-- households and a new household takes in everyone.
insert into space_member (space, member)
  select h.id, p.id from account h cross join account p where h.kind = 'household' and p.kind = 'person';

create function join_households() returns trigger
language plpgsql as $$
begin
  if new.kind = 'person' then
    insert into space_member (space, member) select a.id, new.id from account a where a.kind = 'household';
  elsif new.kind = 'household' then
    insert into space_member (space, member) select new.id, a.id from account a where a.kind = 'person';
  end if;
  return null;
end
$$;
create trigger account_join_households after insert on account
  for each row execute function join_households();

revoke all on space_member from public;
grant select on space_member to openbrain_app;

-- The checks row-level security makes, as the viewer.
create function is_member(space bigint) returns boolean
language sql stable as $$
  select exists (select 1 from space_member s where s.space = $1 and s.member = viewer())
$$;

create function viewer_owns_brain() returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = viewer() and a.owns_brain)
$$;

create function manages_space(space bigint) returns boolean
language sql stable as $$
  select viewer_owns_brain() or exists (select 1 from account a where a.id = $1 and a.manager = viewer())
$$;

create function takes_memories(space bigint) returns boolean
language sql stable as $$
  select not exists (select 1 from account a where a.id = $1 and a.archived_at is not null)
$$;

-- Whether the viewer wrote the first version of the memory old's history. Superseding a memory makes you the author
-- of the new version only, so it never earns the right to retract the memory. A history from before authors were
-- recorded has no first author.
create function wrote_first_version(old uuid) returns boolean
language sql stable as $$
  with recursive line as (
    select m.supersedes, m.author from memory m where m.id = $1
    union all
    select m.supersedes, m.author from memory m join line l on m.id = l.supersedes
  )
  select coalesce((select author = viewer() from line where supersedes is null), false)
$$;

-- Own rows, and a shared space's for its members.
create or replace function viewable(owner bigint) returns boolean
language sql stable as $$
  select viewer() is not null and (owner = viewer() or is_member(owner))
$$;
drop function viewer_shares_households();

-- A supersede or retraction is an insert naming the memory it replaces, and it lands in that memory's space (the
-- memory_inherit_owner trigger runs before this check). In a shared space any member who may write it supersedes a
-- memory; a retraction (kind retraction) is only for the first version's author, the space's manager or the brain owner.
drop policy memory_write on memory;
create policy memory_write on memory for insert with check (
  (viewer() is not null and owner = viewer())
  or (is_member(owner) and takes_memories(owner)
      and (kind <> 'retraction' or manages_space(owner) or wrote_first_version(supersedes)))
  or (viewer_is_agent() and is_household(owner) and kind = 'task' and supersedes is null)
);

-- For the functions below: the shared space with that name, when the viewer is in it or manages it. Any other is
-- answered as missing, so a space's name and members stay private to the people who are in it.
create function space_for(space_name text, out space_id bigint, out space_kind text, out space_manager bigint)
language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  select a.id, a.kind, a.manager into space_id, space_kind, space_manager from account a
  where a.name = space_name and a.kind in ('household', 'space') and (is_member(a.id) or manages_space(a.id));
  if not found then
    raise exception 'no space named %', space_name using errcode = 'no_data_found';
  end if;
end
$$;

create function must_manage(space bigint) returns void
language plpgsql stable security definer set search_path = pg_catalog, public as $$
begin
  if not manages_space(space) then
    raise exception 'only the space''s manager or the brain owner can do that' using errcode = 'insufficient_privilege';
  end if;
end
$$;

create function checked_label(label text) returns text
language plpgsql immutable as $$
begin
  if label is null or length(btrim(label)) not between 1 and 100 then
    raise exception 'label: 1 to 100 characters' using errcode = 'invalid_parameter_value';
  end if;
  return btrim(label);
end
$$;

create function person_named(person_name text) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  found_id bigint;
begin
  select a.id into found_id from account a where a.name = person_name and a.kind = 'person';
  if not found then
    raise exception 'members: no person named %', person_name using errcode = 'invalid_parameter_value';
  end if;
  return found_id;
end
$$;

-- Makes a shared space managed by the signed-in person, with them and the people named as its members.
create function create_space(space_name text, space_label text, member_names text[] default '{}') returns bigint
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  maker bigint := viewer();
  made bigint;
  label text;
begin
  if not exists (select 1 from account a where a.id = maker and a.kind = 'person') then
    raise exception 'only a person can make a shared space' using errcode = 'insufficient_privilege';
  end if;
  if space_name is null or space_name !~ '^[a-z][a-z0-9_-]{0,31}$' or space_name ~ '^eu-\d+$' then
    raise exception 'name: lowercase letters, digits, _ and -, starting with a letter (eu-<number> is kept for end users)'
      using errcode = 'invalid_parameter_value';
  end if;
  label := checked_label(space_label);
  if exists (select 1 from account a where a.name = space_name) then
    raise exception 'name: % is taken', space_name using errcode = 'unique_violation';
  end if;
  perform person_named(n) from unnest(coalesce(member_names, '{}')) n;
  made := nextval('account_id_seq');
  insert into account (id, name, kind, label, manager) values (made, space_name, 'space', label, maker);
  insert into space_member (space, member)
    select made, a.id from account a where a.id = maker or (a.kind = 'person' and a.name = any (member_names))
    on conflict do nothing;
  return made;
end
$$;

create function relabel_space(space_name text, new_label text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  update account set label = checked_label(new_label) where id = s.space_id;
end
$$;

-- True when the person was not yet a member.
create function add_space_member(space_name text, person_name text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  insert into space_member (space, member) values (s.space_id, person_named(person_name)) on conflict do nothing;
  return found;
end
$$;

-- A manager (or the brain owner) removes a member, or a member leaves. The manager stays: a space always has one.
-- True when the person was a member.
create function remove_space_member(space_name text, person_name text) returns boolean
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
  person bigint;
begin
  select * into s from space_for(space_name);
  person := person_named(person_name);
  if person is distinct from viewer() then
    perform must_manage(s.space_id);
  end if;
  if person = s.space_manager then
    raise exception 'a space''s manager can''t be removed from it' using errcode = 'insufficient_privilege';
  end if;
  delete from space_member where space = s.space_id and member = person;
  return found;
end
$$;

-- Hands a space to another of its members. Its manager or the brain owner may, and the old manager may then leave.
-- The household has no manager: the brain owner manages it.
create function set_space_manager(space_name text, person_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
  person bigint;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  if s.space_kind = 'household' then
    raise exception 'the household has no manager: the brain owner manages it' using errcode = 'insufficient_privilege';
  end if;
  person := person_named(person_name);
  if not exists (select 1 from space_member where space = s.space_id and member = person) then
    raise exception 'members: % is not in %; add them first', person_name, space_name using errcode = 'invalid_parameter_value';
  end if;
  update account set manager = person where id = s.space_id;
end
$$;

create function archive_space(space_name text, archived boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  if s.space_kind = 'household' then
    raise exception 'the household is never archived or deleted: everyone shares it, and tasks are filed in it'
      using errcode = 'insufficient_privilege';
  end if;
  update account set archived_at = case when archived then coalesce(archived_at, now()) end where id = s.space_id;
end
$$;

-- Deletes a space that holds no memories (memories are never deleted: archive a space that has some).
create function delete_space(space_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  if s.space_kind = 'household' then
    raise exception 'the household is never archived or deleted: everyone shares it, and tasks are filed in it'
      using errcode = 'insufficient_privilege';
  end if;
  -- A memory being written into the space holds a lock on its account until it commits; this waits for it.
  perform 1 from account where id = s.space_id for update;
  if exists (select 1 from memory m where m.owner = s.space_id) then
    raise exception 'space % holds memories: archive it instead', space_name using errcode = 'object_not_in_prerequisite_state';
  end if;
  delete from account where id = s.space_id;
end
$$;

-- The spaces the signed-in account writes to or manages: its own first, then the shared spaces it is in (and, for
-- the brain owner, every shared space), by name. role is own, manager, member, or admin for the brain owner in a
-- space they manage without being in it.
create function my_spaces()
returns table (name text, label text, kind text, role text, manager text, members text[], archived boolean, can_manage boolean)
language sql stable security definer set search_path = pg_catalog, public as $$
  select * from (
    select a.name, null::text, 'personal', 'own', null::text, array[a.name], false, false
    from account a where a.id = viewer()
    union all
    select s.name, s.label, s.kind,
           case when s.manager = viewer() then 'manager' when is_member(s.id) then 'member' else 'admin' end,
           (select m.name from account m where m.id = s.manager),
           array(select p.name from space_member sm join account p on p.id = sm.member where sm.space = s.id order by p.name collate "C"),
           s.archived_at is not null,
           manages_space(s.id)
    from account s
    where s.kind in ('household', 'space') and (is_member(s.id) or manages_space(s.id))
  ) spaces (name, label, kind, role, manager, members, archived, can_manage)
  order by role = 'own' desc, name collate "C"
$$;

revoke all on function space_for(text), must_manage(bigint), person_named(text) from public;
revoke all on function create_space(text, text, text[]), relabel_space(text, text), add_space_member(text, text),
  remove_space_member(text, text), set_space_manager(text, text), archive_space(text, boolean), delete_space(text),
  my_spaces() from public;
grant execute on function create_space(text, text, text[]), relabel_space(text, text), add_space_member(text, text),
  remove_space_member(text, text), set_space_manager(text, text), archive_space(text, boolean), delete_space(text),
  my_spaces() to openbrain_app;

-- migrate:down
-- Afterwards every person reads every household again, and any of them changes its memories. So this fails while a
-- person's space exists (delete it first; one that holds memories can't be, by design) or while a person is not in a
-- household (add them back), rather than showing anyone what they could not see.
do $$
begin
  if exists (select 1 from account where kind = 'space') then
    raise exception 'shared spaces exist; they would have nowhere to go';
  end if;
  if exists (select 1 from account h cross join account p where h.kind = 'household' and p.kind = 'person'
             and not exists (select 1 from space_member s where s.space = h.id and s.member = p.id)) then
    raise exception 'a person is not in a household, and would see it again';
  end if;
end
$$;

drop function my_spaces();
drop function delete_space(text);
drop function archive_space(text, boolean);
drop function set_space_manager(text, text);
drop function remove_space_member(text, text);
drop function add_space_member(text, text);
drop function relabel_space(text, text);
drop function create_space(text, text, text[]);
drop function person_named(text);
drop function checked_label(text);
drop function must_manage(bigint);
drop function space_for(text);

drop policy memory_write on memory;
create policy memory_write on memory for insert with check (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and kind = 'task' and supersedes is null)
);

create function viewer_shares_households() returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = viewer() and a.kind in ('person', 'household'))
$$;
create or replace function viewable(owner bigint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and viewer_shares_households()))
$$;

drop function wrote_first_version(uuid);
drop function takes_memories(bigint);
drop function manages_space(bigint);
drop function viewer_owns_brain();
drop function is_member(bigint);

drop trigger account_join_households on account;
drop function join_households();
drop table space_member;
drop function check_space_member();

drop index account_one_brain_owner;
alter table account
  drop constraint account_brain_owner_person,
  drop constraint account_space_no_login,
  drop constraint account_household_kept,
  drop constraint account_space_manager,
  drop constraint account_space_fields,
  drop column owns_brain,
  drop column archived_at,
  drop column manager,
  drop column label;
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household', 'agent', 'app', 'end_user'));
