-- migrate:up

-- The work documents took each calendar month (UTC), for an operator who allows only so much of it
-- (DOCUMENT_MONTHLY_ALLOWANCE). A unit is a section indexed or a second spent reading a linked site. It counts work done, not
-- what is kept, so deleting and adding again takes more of it. Only the functions below reach it.
create table document_work (
  month  date primary key,
  units  bigint not null
);
revoke all on document_work from public;

create function document_month() returns date
language sql stable as $$ select date_trunc('month', now() at time zone 'UTC')::date $$;

create function document_work_used() returns bigint
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((select units from document_work where month = document_month()), 0)
$$;

-- Whether there is any of the allowance left. Null is no allowance: there always is.
create function document_allowance_left(allowance bigint) returns boolean
language sql stable as $$ select $1 is null or document_work_used() < $1 $$;

-- Counts work that was done, also what goes past an allowance.
create function count_document_work(done bigint) returns void
language sql security definer set search_path = pg_catalog, public as $$
  insert into document_work (month, units) values (document_month(), greatest(done, 0))
    on conflict (month) do update set units = document_work.units + excluded.units
$$;

-- How many sections can be indexed now, for the script that runs the document model beside a hosted brain. One that has a
-- vector of another model was counted when it got that, so a change of model takes none of the allowance and never waits.
create function document_sections_due(embedding_model text, allowance bigint) returns bigint
language sql stable security definer set search_path = pg_catalog, public as $$
  select count(*) from document_section s
  where (select documents from brain_setting)
    and not exists (select 1 from section_embedding e where e.section = s.id and e.model = embedding_model)
    and ((select document_allowance_left(allowance)) or exists (select 1 from section_embedding e where e.section = s.id))
$$;

revoke all on function document_work_used(), count_document_work(bigint), document_sections_due(text, bigint) from public;
grant execute on function document_work_used(), count_document_work(bigint) to openbrain_app;

-- When the person who linked a site (its author) confirmed that they have the right to copy it and are responsible for
-- it. Null for a site linked before that was asked.
alter table document_site add column confirmed_at timestamptz;

-- migrate:down
alter table document_site drop column confirmed_at;
drop function document_sections_due(text, bigint), count_document_work(bigint), document_allowance_left(bigint), document_work_used(), document_month();
drop table document_work;
