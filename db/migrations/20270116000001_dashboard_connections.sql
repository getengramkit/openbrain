-- migrate:up

-- A dashboard elsewhere that a person let show their memories (src/proofs.ts). It may act as the client token the
-- person connected it with, by naming this connection; the next migration gives each connection its own key. It is that token's shadow:
-- it reaches what the token does, and ends when the token is revoked. Only a token limited to reading may have one, and
-- one whose limits have since been widened or cleared can't be used through a connection until it only reads again.
create table dashboard_connection (
  id          uuid primary key default gen_random_uuid(),
  token_hash  text not null references client_token (token_hash) on delete cascade,
  subject     text not null check (length(subject) between 1 and 200),
  created_at  timestamptz not null default now(),
  ended_at    timestamptz
);
create unique index dashboard_connection_live on dashboard_connection (token_hash, subject) where ended_at is null;

revoke all on dashboard_connection from public;
grant select, insert on dashboard_connection to openbrain_app;
grant update (ended_at) on dashboard_connection to openbrain_app;

-- Whether a token is a live client token of a person's, limited to spaces, and only reads them.
create function token_only_reads(hash text) returns boolean
language sql stable as $$
  select exists (
    select 1 from client_token t
    join account a on a.id = t.account and a.kind = 'person' and a.removed_at is null
    join client_limit l on l.account = t.account and l.client = t.client
    where t.token_hash = hash and t.revoked_at is null
      and not exists (select 1 from client_access c where c.account = t.account and c.client = t.client and c.access <> 'read'))
$$;

-- migrate:down
drop function token_only_reads(text);
drop table dashboard_connection;
