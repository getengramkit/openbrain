-- migrate:up

-- One token per tool a person uses, so a new tool gets its own token without replacing the others,
-- and a lost one is revoked alone. account.token_hash stays the person's own token. Only hashes are
-- stored. The app reads tokens to sign requests in; only the owner role (scripts/account.ts) mints
-- and revokes them.
create table client_token (
  token_hash  text primary key check (token_hash ~ '^[0-9a-f]{64}$'),
  account     smallint not null references account (id),
  -- The tool, e.g. claude-code-laptop or open-webui. Stamped on what it writes as metadata.client.
  client      text not null check (client ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

-- A client has one live token per person; minting a new one revokes the old.
create unique index client_token_live on client_token (account, client) where revoked_at is null;

revoke all on client_token from public;
grant select on client_token to openbrain_app;

-- migrate:down
drop table client_token;
