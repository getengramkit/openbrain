-- migrate:up
-- A person removed from the brain: out of every shared space, the household included, signed out everywhere, and never
-- added to a space again. Their account stays, with everything they wrote, so the spaces keep their memories and
-- history keeps its authors.
alter table account
  add column removed_at timestamptz,
  add constraint account_removed_person check (removed_at is null or kind = 'person'),
  add constraint account_owner_stays check (not (owns_brain and removed_at is not null));

-- Spaces name only people still in the brain.
create or replace function person_named(person_name text) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, public as $$
declare
  found_id bigint;
begin
  select a.id into found_id from account a where a.name = person_name and a.kind = 'person' and a.removed_at is null;
  if not found then
    raise exception 'members: no person named %', person_name using errcode = 'invalid_parameter_value';
  end if;
  return found_id;
end
$$;

-- No one, not even the database owner, puts a removed person in a space.
create or replace function check_space_member() returns trigger
language plpgsql as $$
begin
  if not exists (select 1 from account a where a.id = new.space and a.kind in ('household', 'space')) then
    raise exception 'account % is not a shared space', new.space using errcode = 'check_violation';
  end if;
  if not exists (select 1 from account a where a.id = new.member and a.kind = 'person' and a.removed_at is null) then
    raise exception 'only people still in the brain are members of shared spaces' using errcode = 'check_violation';
  end if;
  return new;
end
$$;

create or replace function join_households() returns trigger
language plpgsql as $$
begin
  if new.kind = 'person' then
    insert into space_member (space, member) select a.id, new.id from account a where a.kind = 'household';
  elsif new.kind = 'household' then
    insert into space_member (space, member) select new.id, a.id from account a where a.kind = 'person' and a.removed_at is null;
  end if;
  return null;
end
$$;

-- The brain owner removes a person, never themselves. The spaces the person managed pass to the brain owner, who
-- joins any they weren't in; then the person leaves every space, and all their ways in end. Run by the account
-- script as the brain owner; the app never removes anyone.
create function remove_person(person_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  owner bigint;
  person bigint;
begin
  select a.id into owner from account a where a.owns_brain;
  if owner is distinct from viewer() then
    raise exception 'only the brain owner removes a person' using errcode = 'insufficient_privilege';
  end if;
  person := person_named(person_name);
  if person = owner then
    raise exception 'the brain owner can''t be removed' using errcode = 'insufficient_privilege';
  end if;
  insert into space_member (space, member)
    select s.id, owner from account s where s.kind = 'space' and s.manager = person
    on conflict do nothing;
  update account set manager = owner where kind = 'space' and manager = person;
  delete from space_member where member = person;
  update client_token set revoked_at = now() where account = person and revoked_at is null;
  update account set removed_at = now(), token_hash = null, password_hash = null, webui_email = null where id = person;
end
$$;

revoke all on function remove_person(text) from public;

-- migrate:down
-- Undoing this would let a removed person be put back in spaces and households by name, so it fails while one exists.
do $$
begin
  if exists (select 1 from account where removed_at is not null) then
    raise exception 'a person has been removed from the brain; going back would let them into spaces again';
  end if;
end
$$;

drop function remove_person(text);

create or replace function join_households() returns trigger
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

create or replace function check_space_member() returns trigger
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

create or replace function person_named(person_name text) returns bigint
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

alter table account
  drop constraint account_owner_stays,
  drop constraint account_removed_person,
  drop column removed_at;
