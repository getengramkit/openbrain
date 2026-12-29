-- migrate:up

-- Documents: files people add for reference (runbooks, policies, handbooks), found by search beside memories. A file is
-- split into sections, and search answers with sections. Unlike memories they change all the time, so they have tables of
-- their own that allow update and delete, and memory's rule that nothing changes is untouched.
--
-- A document belongs to a person or a shared space, and the same people see it as see a memory there. In a shared space
-- any member adds; whoever added a document, the space's manager or the brain owner replaces or deletes it. An archived
-- space takes no new documents, but what is there can still be deleted. A limited token (*_token_limits.sql) sees the
-- documents of the spaces it reaches, and adds, replaces and deletes them only where it has write access.

-- The brain's switches, in one row. Only the functions below change it.
create table brain_setting (
  one        boolean primary key default true check (one),
  documents  boolean not null default false
);
insert into brain_setting default values;
revoke all on brain_setting from public;
grant select on brain_setting to openbrain_app;

-- Whether the viewer has documents: the switch is on, and they are a person. Agents, apps and end users have none.
create function documents_on() returns boolean
language sql stable as $$
  select exists (select 1 from brain_setting where documents)
     and exists (select 1 from account a where a.id = viewer() and a.kind = 'person')
$$;

create function turn_documents(turned_on boolean) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if not viewer_owns_brain() then
    raise exception 'only the brain owner turns documents on or off' using errcode = 'insufficient_privilege';
  end if;
  if token_limited() then
    raise exception 'this tool''s token is limited to certain spaces, and can''t turn documents on or off for the whole brain' using errcode = 'insufficient_privilege';
  end if;
  update brain_setting set documents = turned_on;
end
$$;

create table document (
  id          uuid primary key default uuidv7(),
  owner       bigint not null references account (id),
  -- The person who added it, kept when someone replaces its text.
  author      bigint not null references account (id),
  path        text not null check (length(path) between 1 and 300),
  title       text not null check (length(title) between 1 and 300),
  -- The file as it was added, for export. Search reads the sections.
  content     text not null,
  hash        text not null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (owner, path)
);

create function set_document_author() returns trigger
language plpgsql as $$
begin
  new.author := viewer();
  return new;
end
$$;
create trigger document_set_author before insert on document
  for each row execute function set_document_author();

-- owner, path and title are copied from the document, so a section is checked and found without looking it up.
create table document_section (
  id        uuid primary key default uuidv7(),
  document  uuid not null references document (id) on delete cascade,
  owner     bigint not null,
  position  bigint not null,
  path      text not null,
  title     text not null,
  heading   text not null,
  body      text not null,
  -- A name such as ldap-auth is often only in the path.
  search    tsvector generated always as (
    setweight(to_tsvector('english', translate(path, '/-_.', '    ') || ' ' || title || ' ' || heading), 'A') ||
    setweight(to_tsvector('english', body), 'B')) stored,
  unique (document, position)
);
create index document_section_search on document_section using gin (search);

-- Derived data, as memory_embedding is.
create table section_embedding (
  section    uuid not null references document_section (id) on delete cascade,
  model      text not null,
  embedding  vector not null,
  primary key (section, model)
);
create index section_embedding_nomic_hnsw on section_embedding
  using hnsw ((embedding::vector(768)) vector_cosine_ops) where model = 'nomic-embed-text';

-- Whether the request's token may change documents in this space: any but a limited one without write access there.
create function token_writes_documents(space bigint) returns boolean
language sql stable as $$
  select not token_limited() or token_access($1) is not distinct from 'write'
$$;

-- Whether the viewer may replace or delete a document with this owner and author.
create function changes_document(owner bigint, author bigint) returns boolean
language sql stable as $$
  select viewer() is not null and ($1 = viewer() or (is_member($1) and ($2 = viewer() or manages_space($1))))
     and token_writes_documents($1)
$$;

alter table document enable row level security;
alter table document_section enable row level security;
alter table section_embedding enable row level security;

create policy document_read on document for select using (viewable(owner));
create policy document_add on document for insert
  with check (documents_on() and viewable(owner) and takes_memories(owner) and token_writes_documents(owner));
create policy document_replace on document for update
  using (changes_document(owner, author))
  with check (documents_on() and changes_document(owner, author) and takes_memories(owner));
create policy document_delete on document for delete using (changes_document(owner, author));

create policy section_read on document_section for select using (viewable(owner));
create policy section_add on document_section for insert with check (coalesce((
  select d.owner = document_section.owner and changes_document(d.owner, d.author) from document d where d.id = document_section.document), false));
create policy section_delete on document_section for delete using (coalesce((
  select changes_document(d.owner, d.author) from document d where d.id = document_section.document), false));

-- As memory_token_read: restrictive, and the subquery is asked once per statement.
create policy document_token_read on document as restrictive for select using (
  not (select token_limited()) or token_access(owner) is not null
);
create policy section_token_read on document_section as restrictive for select using (
  not (select token_limited()) or token_access(owner) is not null
);

-- A vector is visible when its section is, looked up per vector as memory_embedding's are.
create policy section_embedding_read on section_embedding for select
  using (coalesce((select true from document_section s where s.id = section_embedding.section), false));
create policy section_embedding_add on section_embedding for insert
  with check (coalesce((select true from document_section s where s.id = section_embedding.section), false));

revoke all on document, document_section, section_embedding from public;
grant select, insert, delete on document to openbrain_app;
grant update (title, content, hash, updated_at) on document to openbrain_app;
grant select, insert, delete on document_section to openbrain_app;
grant select, insert on section_embedding to openbrain_app;

-- What the whole brain holds, whoever added it: counts only, for the settings page and a plan's limit.
create function document_usage(embedding_model text, out documents int, out sections int, out waiting int)
language sql stable security definer set search_path = pg_catalog, public as $$
  select (select count(*)::int from document), (select count(*)::int from document_section),
         (select count(*)::int from document_section s
          where not exists (select 1 from section_embedding e where e.section = s.id and e.model = embedding_model))
$$;

revoke all on function turn_documents(boolean), document_usage(text) from public;
grant execute on function turn_documents(boolean), document_usage(text) to openbrain_app;

-- Deletes a space that holds no memories and no documents.
create or replace function delete_space(space_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  if s.space_kind = 'household' then
    raise exception 'the household is never archived or deleted: everyone shares it, and tasks are filed in it'
      using errcode = 'insufficient_privilege';
  end if;
  -- A memory being written into the space holds a lock on its account until it commits; this waits for it.
  perform 1 from account where id = s.space_id for update;
  if exists (select 1 from memory m where m.owner = s.space_id) then
    raise exception 'space % holds memories: archive it instead', space_name using errcode = 'object_not_in_prerequisite_state';
  end if;
  if exists (select 1 from document d where d.owner = s.space_id) then
    raise exception 'space % holds documents: delete them first', space_name using errcode = 'object_not_in_prerequisite_state';
  end if;
  delete from account where id = s.space_id;
end
$$;

-- migrate:down
create or replace function delete_space(space_name text) returns void
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  s record;
begin
  select * into s from space_for(space_name);
  perform must_manage(s.space_id);
  if s.space_kind = 'household' then
    raise exception 'the household is never archived or deleted: everyone shares it, and tasks are filed in it'
      using errcode = 'insufficient_privilege';
  end if;
  -- A memory being written into the space holds a lock on its account until it commits; this waits for it.
  perform 1 from account where id = s.space_id for update;
  if exists (select 1 from memory m where m.owner = s.space_id) then
    raise exception 'space % holds memories: archive it instead', space_name using errcode = 'object_not_in_prerequisite_state';
  end if;
  delete from account where id = s.space_id;
end
$$;

drop function document_usage(text);
drop table section_embedding;
drop table document_section;
drop table document;
drop function set_document_author();
drop function changes_document(bigint, bigint);
drop function token_writes_documents(bigint);
drop function turn_documents(boolean);
drop function documents_on();
drop table brain_setting;
