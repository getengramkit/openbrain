-- migrate:up

-- Search by meaning as a nearest-neighbour lookup instead of a distance to every vector. memory_embedding.embedding
-- has no fixed size, so models can be swapped; the index casts the default model's vectors (nomic-embed-text, 768
-- dimensions) to their size. Another model still works, without an index.
create index memory_embedding_nomic_hnsw on memory_embedding
  using hnsw ((embedding::vector(768)) vector_cosine_ops) where model = 'nomic-embed-text';

-- Substring matching (ilike '%word%') through an index instead of reading every title and content.
create extension if not exists pg_trgm;
create index memory_title_trgm on memory using gin (title gin_trgm_ops);
create index memory_content_trgm on memory using gin (content gin_trgm_ops);

-- Under row-level security Postgres uses an index only for leakproof operators, so as the app role both keyword
-- indexes (memory_search_idx and the trigram ones) were never used. ilike and tsvector @@ tsquery can fail only on
-- their pattern, which the app builds, never on a row's value, so they reveal nothing about rows they reject.
-- Catalog flags: pg_dump does not keep them, so re-run this after restoring into a new cluster.
alter function texticlike(text, text) leakproof;
alter function ts_match_vq(tsvector, tsquery) leakproof;

-- The same rule as before (a vector is visible when its memory is), as a lookup per vector instead of an exists
-- that Postgres turns into a scan of every visible memory, so the vector index's candidates are checked one by one.
alter policy embedding_read on memory_embedding
  using (coalesce((select true from memory m where m.id = memory_embedding.memory_id), false));
alter policy embedding_delete on memory_embedding
  using (coalesce((select true from memory m where m.id = memory_embedding.memory_id), false));

-- migrate:down
alter policy embedding_delete on memory_embedding using (exists (select 1 from memory m where m.id = memory_embedding.memory_id));
alter policy embedding_read on memory_embedding using (exists (select 1 from memory m where m.id = memory_embedding.memory_id));
alter function ts_match_vq(tsvector, tsquery) not leakproof;
alter function texticlike(text, text) not leakproof;
drop index memory_content_trgm;
drop index memory_title_trgm;
drop index memory_embedding_nomic_hnsw;
