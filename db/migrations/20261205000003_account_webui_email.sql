-- migrate:up

-- The email a person signs in to Open WebUI with. Open WebUI's tool calls name their user by email in a
-- signed JWT, and OpenBrain acts as the person with that email (src/openwebui.ts). Stored lowercase, so
-- the lookup ignores case; households cannot sign in, so they have none. Set with scripts/account.ts.
alter table account add column webui_email text unique
  check (webui_email is null or (webui_email = lower(webui_email) and webui_email like '%_@_%' and kind = 'person'));

-- migrate:down
alter table account drop column webui_email;
