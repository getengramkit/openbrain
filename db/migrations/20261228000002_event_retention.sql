-- migrate:up

-- Events are a usage log. Where a limit is set, one past keep_days is deleted, and a search's text is dropped from one
-- past query_days, keeping which memories it recalled; a null limit keeps them all. The server runs it every day when
-- EVENT_RETENTION_DAYS or QUERY_RETENTION_DAYS is set (src/server.ts); the app can run it, though it still can't change
-- or delete events any other way. Answers how many events went and how many lost their search text.
create function expire_events(keep_days int, query_days int, out deleted int, out stripped int)
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if keep_days < 1 or query_days < 1 then
    raise exception 'expire_events keeps at least a day of events';
  end if;
  deleted := 0;
  stripped := 0;
  if keep_days is not null then
    delete from event where occurred_at < now() - make_interval(days => keep_days);
    get diagnostics deleted = row_count;
  end if;
  if query_days is not null then
    update event set detail = detail - 'query'
    where detail ? 'query' and occurred_at < now() - make_interval(days => query_days);
    get diagnostics stripped = row_count;
  end if;
end
$$;

revoke all on function expire_events(int, int) from public;
grant execute on function expire_events(int, int) to openbrain_app;

-- migrate:down
drop function expire_events(int, int);
