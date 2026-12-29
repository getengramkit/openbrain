-- migrate:up

-- Memories stay immutable, with two exceptions: erase_end_user erasing its owner, and purge_memory deleting the
-- versions it names, for a removal request on content that must not be kept.
create or replace function reject_memory_change() returns trigger
language plpgsql as $$
begin
  if tg_level = 'ROW' and tg_op = 'DELETE' then
    if old.owner::text = current_setting('openbrain.erasing', true) then
      return old;
    end if;
    if old.id::text = any(string_to_array(current_setting('openbrain.purging', true), ',')) then
      return old;
    end if;
  end if;
  raise exception 'memories are immutable: % is not allowed, supersede the memory instead', tg_op;
end
$$;

-- Deletes one memory everywhere the brain keeps it, as a removal request needs: every version of its history, from
-- any version named (the ones before it and the ones after, its retraction too), their vectors, and the events that
-- name a version or hold the text of one of its titles (searches for it), or one of the phrases given. Titles shorter
-- than 4 characters aren't matched, as they'd match unrelated searches. Answers with the ids deleted and how many
-- vectors and events went, never their text. Only the database owner may run it (scripts/purge.ts), never the app.
-- Deleted rows stay in the table's free space and the write-ahead log until they are rewritten; the script runs
-- VACUUM FULL and a checkpoint after it for that.
create function purge_memory(target uuid, phrases text[] default '{}') returns jsonb
language plpgsql set search_path = pg_catalog, public as $$
declare
  chain uuid[];
  needles text[];
  embeddings int;
  events int;
begin
  with recursive older(id, supersedes) as (
    select m.id, m.supersedes from memory m where m.id = target
    union
    select m.id, m.supersedes from memory m join older o on m.id = o.supersedes
  ), newer(id) as (
    select m.id from memory m where m.id = target
    union
    select m.id from memory m join newer n on m.supersedes = n.id
  )
  select coalesce(array_agg(id order by id), '{}') into chain from (select id from older union select id from newer) versions;

  select coalesce(array_agg(distinct needle), '{}') into needles from (
    select lower(title) as needle from memory where id = any(chain) and length(title) >= 4
    union
    select lower(p) from unnest(phrases) p where length(p) >= 1
  ) n;

  delete from event e
  where e.detail->'ids' ?| (select coalesce(array_agg(c::text), '{}') from unnest(chain) c)
     or exists (select 1 from unnest(needles) n where position(n in lower(e.detail::text)) > 0);
  get diagnostics events = row_count;

  delete from memory_embedding where memory_id = any(chain);
  get diagnostics embeddings = row_count;

  perform set_config('openbrain.purging', array_to_string(chain, ','), true);
  delete from memory where id = any(chain);
  perform set_config('openbrain.purging', '', true);

  return jsonb_build_object('ids', to_jsonb(chain), 'embeddings', embeddings, 'events', events);
end
$$;

revoke all on function purge_memory(uuid, text[]) from public;

-- migrate:down
drop function purge_memory(uuid, text[]);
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
