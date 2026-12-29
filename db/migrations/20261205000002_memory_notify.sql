-- migrate:up

-- Tells listeners (the /api/stream feed) about each new memory, including the ones that supersede or
-- retract another. The payload names the memory; it never carries content. Postgres delivers it only
-- when the inserting transaction commits.
create function notify_memory_created() returns trigger
language plpgsql as $$
declare
  space text := (select name from account where id = new.owner);
  payload text := json_build_object('id', new.id, 'kind', new.kind, 'space', space, 'tags', new.tags, 'title', left(new.title, 120))::text;
begin
  -- pg_notify fails at 8000 bytes, which would fail the insert; a payload without tags is better than no memory.
  if octet_length(payload) >= 8000 then
    payload := json_build_object('id', new.id, 'kind', new.kind, 'space', space, 'tags', '[]'::json, 'title', left(new.title, 120))::text;
  end if;
  perform pg_notify('memory_created', payload);
  return null;
end
$$;

create trigger memory_notify after insert on memory
  for each row execute function notify_memory_created();

-- migrate:down
drop trigger memory_notify on memory;
drop function notify_memory_created();
