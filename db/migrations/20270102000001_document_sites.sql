-- migrate:up

-- Documentation sites a person linked: each page is a document of the site, kept as a file's text is and found the same
-- way. The same people see, add, refresh and remove a site as a document (*_documents.sql), limited tokens included.
create table document_site (
  id          uuid primary key default uuidv7(),
  owner       bigint not null references account (id) on delete cascade,
  -- The person who linked it.
  author      bigint not null references account (id),
  url         text not null check (length(url) between 1 and 2000),
  -- How its last reading went; reason says why it failed, or what was left out.
  status      text not null default 'reading' check (status in ('reading', 'done', 'failed')),
  reason      text,
  -- The pages the last reading found, and how many of them it has been through.
  found       bigint not null default 0,
  read        bigint not null default 0,
  -- The reading that is running, and when it last said so: one whose process stopped is never finished.
  reading     uuid not null,
  beat_at     timestamptz not null default now(),
  created_at  timestamptz not null default now(),
  read_at     timestamptz,
  unique (owner, url)
);
create trigger document_site_set_author before insert on document_site
  for each row execute function set_document_author();

-- The site a page is from and its address there; a file has neither.
alter table document
  add column site uuid references document_site (id) on delete cascade,
  add column url text check (length(url) between 1 and 2000),
  add constraint document_page check ((site is null) = (url is null));
create index document_of_site on document (site) where site is not null;

alter table document_site enable row level security;

create policy document_site_read on document_site for select using (viewable(owner));
create policy document_site_add on document_site for insert
  with check (documents_on() and viewable(owner) and takes_memories(owner) and token_writes_documents(owner));
create policy document_site_change on document_site for update using (changes_document(owner, author)) with check (changes_document(owner, author));
create policy document_site_delete on document_site for delete using (changes_document(owner, author));
create policy document_site_token_read on document_site as restrictive for select using (
  not (select token_limited()) or token_access(owner) is not null
);

revoke all on document_site from public;
grant select, insert, delete on document_site to openbrain_app;
grant update (status, reason, found, read, reading, beat_at, read_at) on document_site to openbrain_app;

-- migrate:down
delete from document where site is not null;
alter table document drop constraint document_page, drop column site, drop column url;
drop table document_site;
