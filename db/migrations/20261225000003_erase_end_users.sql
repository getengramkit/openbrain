-- migrate:up

-- A person's privacy rights reach a developer's app: the app can hand over everything one of its end users stored,
-- and erase it. Memories stay immutable everywhere else. A memory can be deleted only while erase_end_user is
-- erasing its owner, and only by the owner role, since openbrain_app has no DELETE on memory at all.
create or replace function reject_memory_change() returns trigger
language plpgsql as $$
begin
  if tg_level = 'ROW' and tg_op = 'DELETE' then
    if old.owner::text = current_setting('openbrain.erasing', true) then
      return old;
    end if;
  end if;
  raise exception 'memories are immutable: % is not allowed, supersede the memory instead', tg_op;
end
$$;

-- One of the signed-in app's end users and everything it stored, as JSON: every version of every memory (retractions
-- too), oldest first, and its events (the searches and tool calls made as it). Null when the app has no end user
-- with that id. Embeddings are left out: they are derived from the memories' text.
create function export_end_user(external text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select jsonb_build_object(
    'endUser', jsonb_build_object('id', a.external_id, 'account', a.name, 'disabled', a.disabled_at is not null, 'createdAt', a.created_at),
    'memories', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'createdAt', m.created_at, 'title', m.title, 'content', m.content, 'kind', m.kind, 'tags', m.tags,
        'source', m.source, 'supersedes', m.supersedes, 'metadata', m.metadata, 'writer', m.writer
      ) order by m.created_at, m.id)
      from memory m where m.owner = a.id), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', e.id, 'occurredAt', e.occurred_at, 'kind', e.kind, 'name', e.name, 'source', e.source, 'key', e.key, 'detail', e.detail
      ) order by e.occurred_at, e.id)
      from event e where e.owner = a.id), '[]'::jsonb)
  )
  from account a where a.app = viewer() and a.external_id = external
$$;

-- Erases one of the signed-in app's end users: its memories (every version), their vectors, its events and its
-- account. Returns the erased account's name, or null when the app has no end user with that id. The account row
-- is locked first, so a write for this end user that is under way finishes before it, or fails after.
create function erase_end_user(external text) returns text
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  target bigint;
  erased text;
begin
  select a.id, a.name into target, erased from account a
  where a.app = viewer() and a.external_id = external and a.kind = 'end_user'
  for update;
  if not found then
    return null;
  end if;
  perform set_config('openbrain.erasing', target::text, true);
  delete from memory_embedding e using memory m where m.id = e.memory_id and m.owner = target;
  delete from event where owner = target;
  delete from memory where owner = target;
  perform set_config('openbrain.erasing', '', true);
  delete from account where id = target;
  return erased;
end
$$;

revoke all on function export_end_user(text), erase_end_user(text) from public;
grant execute on function export_end_user(text), erase_end_user(text) to openbrain_app;

-- migrate:down
drop function erase_end_user(text);
drop function export_end_user(text);
create or replace function reject_memory_change() returns trigger
language plpgsql as $$
begin
  raise exception 'memories are immutable: % is not allowed, supersede the memory instead', tg_op;
end
$$;
