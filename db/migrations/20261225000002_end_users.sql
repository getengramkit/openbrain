-- migrate:up

-- A developer API on one brain. An app account is a developer's key, signed in with a client token: it creates end
-- users and acts for one of them per request (the X-End-User header, src/http.ts). An end user is one person using
-- the developer's app, known to it by its own id (external_id). It reads and writes its own space only: never a
-- household's, a person's, its app's or another end user's. It can't sign in by itself; only its app acts for it.
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household', 'agent', 'app', 'end_user'));

alter table account
  add column app bigint references account (id),
  -- Printable ASCII without spaces, so it fits in a header and a URL path: user ids, emails, auth0|..., UUIDs.
  add column external_id text check (external_id ~ '^[!-~]{1,128}$'),
  add column disabled_at timestamptz,
  add constraint account_end_user_shape check ((kind = 'end_user') = (app is not null) and (app is null) = (external_id is null)),
  add constraint account_end_user_no_login check (kind <> 'end_user' or (token_hash is null and password_hash is null)),
  add constraint account_disabled_end_user check (disabled_at is null or kind = 'end_user'),
  add constraint account_end_user_unique unique (app, external_id);

-- Numbers new accounts, so end users are created concurrently, one insert each. scripts/account.ts uses it too.
create sequence account_id_seq owned by account.id;
select setval('account_id_seq', (select max(id) from account));
alter table account alter column id set default nextval('account_id_seq');

-- Households are open to the people who share them; agents, apps and end users are not (an agent's
-- agent-readable exception is in the memory policies).
create function viewer_shares_households() returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = viewer() and a.kind in ('person', 'household'))
$$;

create or replace function viewable(owner bigint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and viewer_shares_households()))
$$;

-- Creates one of the signed-in app's end users, or finds it when it exists, and says which. The app role can't write
-- accounts: this is the only way it adds one, and only an end user of the app that asks. An existing end user is
-- returned as it is, so creating a disabled one again does not enable it.
create function create_end_user(external text, out account_id bigint, out created boolean)
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  asking bigint := viewer();
begin
  if not exists (select 1 from account a where a.id = asking and a.kind = 'app') then
    raise exception 'only an app account can create end users' using errcode = 'insufficient_privilege';
  end if;
  select a.id into account_id from account a where a.app = asking and a.external_id = external;
  if found then
    created := false;
    return;
  end if;
  account_id := nextval('account_id_seq');
  insert into account (id, name, kind, app, external_id) values (account_id, 'eu-' || account_id, 'end_user', asking, external)
    on conflict (app, external_id) do nothing;
  created := found;
  -- Another request created it between the lookup and the insert.
  if not created then
    select a.id into account_id from account a where a.app = asking and a.external_id = external;
  end if;
end
$$;

-- Disables (or enables again) one of the signed-in app's end users. Null when the app has no end user with that id.
create function set_end_user_disabled(external text, is_disabled boolean) returns boolean
language sql security definer set search_path = pg_catalog, public as $$
  update account set disabled_at = case when is_disabled then coalesce(disabled_at, now()) end
  where app = viewer() and external_id = external
  returning true
$$;

-- The end users with current memories that have no vector for a model ($1), created from $2 on when it is given.
-- The embedder runs as each of them (src/server.ts); this finds them in one query instead of a query per end user.
-- Only account ids leave it.
create function end_users_to_embed(model text, since timestamptz) returns setof bigint
language sql stable security definer set search_path = pg_catalog, public as $$
  select distinct m.owner from memory m join account a on a.id = m.owner and a.kind = 'end_user'
  where ($2 is null or m.created_at >= $2) and m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id)
    and not exists (select 1 from memory_embedding e where e.memory_id = m.id and e.model = $1)
$$;

revoke all on function create_end_user(text), set_end_user_disabled(text, boolean), end_users_to_embed(text, timestamptz) from public;
grant execute on function create_end_user(text), set_end_user_disabled(text, boolean), end_users_to_embed(text, timestamptz) to openbrain_app;

-- migrate:down
drop function end_users_to_embed(text, timestamptz);
drop function set_end_user_disabled(text, boolean);
drop function create_end_user(text);
create or replace function viewable(owner bigint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and not viewer_is_agent()))
$$;
drop function viewer_shares_households();
alter table account alter column id drop default;
drop sequence account_id_seq;
-- Fails while an app or end user account exists; remove their tokens, memories and accounts first.
alter table account
  drop constraint account_end_user_unique,
  drop constraint account_disabled_end_user,
  drop constraint account_end_user_no_login,
  drop constraint account_end_user_shape,
  drop column disabled_at,
  drop column external_id,
  drop column app;
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household', 'agent'));
