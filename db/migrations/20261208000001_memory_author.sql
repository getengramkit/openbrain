-- migrate:up

-- Who wrote each version: the signed-in account (for Open WebUI, the person its JWT names), set here
-- from viewer() so no writer can name someone else. A household memory's owner is the household, so
-- this is how readers (a task listener) know which person filed a task. Null for memories
-- written before this column existed.
alter table memory add column author smallint references account (id);

create function set_memory_author() returns trigger
language plpgsql as $$
begin
  new.author := viewer();
  return new;
end
$$;
create trigger memory_set_author before insert on memory
  for each row execute function set_memory_author();

-- current_memory selects m.*, so it is recreated to include the new column.
create or replace view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);

-- migrate:down
drop trigger memory_set_author on memory;
drop function set_memory_author();
drop view current_memory;
alter table memory drop column author;
create view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;
