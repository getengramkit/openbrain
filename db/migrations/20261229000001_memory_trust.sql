-- migrate:up

-- What a memory says about itself besides its text (src/trust.ts): when it needs a fresh look, how it is known, how it
-- turned out, what it rests on, and where and when it holds. All optional; the columns are added empty, without
-- rewriting the table, and an OpenBrain from before them ignores them.
alter table memory
  -- 'infinity' means never. Without a date, the app goes by the kind's age.
  add column recheck_on date,
  add column basis text check (basis in ('stated', 'observed', 'inferred', 'copied')),
  add column confidence text check (confidence in ('low', 'medium', 'high')),
  add column outcome jsonb check (jsonb_typeof(outcome) = 'object'),
  add column evidence jsonb check (jsonb_typeof(evidence) = 'array'),
  add column scope text check (length(scope) between 1 and 500),
  add column effective_from date,
  add column effective_to date,
  add column reopen_when text check (length(reopen_when) between 1 and 500),
  add constraint memory_effective_order check (effective_from <= effective_to),
  -- A null inside a check passes it, so what is missing is spelled out as false.
  add constraint memory_copied_has_source check (basis is distinct from 'copied' or coalesce(jsonb_array_length(evidence), 0) > 0),
  add constraint memory_verified_has_check check (
    outcome->>'status' is distinct from 'verified'
    or (coalesce(outcome->'check'->>'passed', '') = 'true' and coalesce(outcome->'check'->>'what', '') <> '')
  ),
  add constraint memory_trust_no_secrets check (
    not contains_secret(coalesce(outcome::text, '') || ' ' || coalesce(evidence::text, '') || ' ' || coalesce(scope, '') || ' ' || coalesce(reopen_when, ''))
  );

-- m.* is fixed when a view is made, so it is made again to carry the new columns.
create or replace view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);

-- An end user's export holds everything stored of them, so these too, where a memory has them.
create or replace function export_end_user(external text) returns jsonb
language sql stable security definer set search_path = pg_catalog, public as $$
  select jsonb_build_object(
    'endUser', jsonb_build_object('id', a.external_id, 'account', a.name, 'disabled', a.disabled_at is not null, 'createdAt', a.created_at),
    'memories', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'createdAt', m.created_at, 'title', m.title, 'content', m.content, 'kind', m.kind, 'tags', m.tags,
        'source', m.source, 'supersedes', m.supersedes, 'metadata', m.metadata, 'writer', m.writer
      ) || jsonb_strip_nulls(jsonb_build_object(
        'recheckOn', m.recheck_on, 'basis', m.basis, 'confidence', m.confidence, 'outcome', m.outcome, 'evidence', m.evidence,
        'scope', m.scope, 'effectiveFrom', m.effective_from, 'effectiveTo', m.effective_to, 'reopenWhen', m.reopen_when
      )) order by m.created_at, m.id)
      from memory m where m.owner = a.id), '[]'::jsonb),
    'events', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', e.id, 'occurredAt', e.occurred_at, 'kind', e.kind, 'name', e.name, 'source', e.source, 'key', e.key, 'detail', e.detail
      ) order by e.occurred_at, e.id)
      from event e where e.owner = a.id), '[]'::jsonb)
  )
  from account a where a.app = viewer() and a.external_id = external
$$;

-- migrate:down
create or replace function export_end_user(external text) returns jsonb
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

drop view current_memory;
alter table memory
  drop column recheck_on, drop column basis, drop column confidence, drop column outcome, drop column evidence,
  drop column scope, drop column effective_from, drop column effective_to, drop column reopen_when;
create view current_memory with (security_invoker = true) as
  select m.* from memory m
  where m.kind <> 'retraction'
    and not exists (select 1 from memory s where s.supersedes = m.id);
grant select on current_memory to openbrain_app;
