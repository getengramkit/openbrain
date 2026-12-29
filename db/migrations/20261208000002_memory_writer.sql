-- migrate:up

-- The tool that wrote each version: the signed-in client token's client (open-webui for Open WebUI),
-- else the request's User-Agent. The server sets it from the request, never from the memory a caller
-- sends, so unlike metadata.client it can't be claimed. Readers that act on memories (the task-board
-- listeners) use it to refuse tasks a chat model wrote. Null for memories written before this column.
alter table memory add column writer text;

-- current_memory selects m.*, so it is recreated to include the new column.
create or replace view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);

-- migrate:down
drop view current_memory;
alter table memory drop column writer;
create view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;
