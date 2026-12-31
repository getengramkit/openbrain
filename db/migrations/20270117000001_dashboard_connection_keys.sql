-- migrate:up

-- A dashboard connection holds the public key it was made with (src/proofs.ts): the dashboard's browser keeps the private
-- half and signs its own proofs with it, so the brain trusts no key but the one each connection brought, and fetches
-- nothing. public_key is a raw Ed25519 public key. Connections made before had none, and could only be opened by a key
-- the brain fetched from the dashboard, so they are ended here; their rows stay, as history. Every live connection has a
-- key. The account at the dashboard that a connection was made for is no longer recorded: nothing reads it.
alter table dashboard_connection add column public_key bytea check (octet_length(public_key) = 32);
update dashboard_connection set ended_at = now() where ended_at is null;
drop index dashboard_connection_live;
alter table dashboard_connection drop column subject;
alter table dashboard_connection add constraint dashboard_connection_keyed check (ended_at is not null or public_key is not null);

-- migrate:down
-- Connections made since have no account at the dashboard to name, so going back ends them all, and subject comes back
-- empty for every row.
update dashboard_connection set ended_at = now() where ended_at is null;
alter table dashboard_connection drop constraint dashboard_connection_keyed;
alter table dashboard_connection drop column public_key;
alter table dashboard_connection add column subject text check (length(subject) between 1 and 200);
create unique index dashboard_connection_live on dashboard_connection (token_hash, subject) where ended_at is null;
