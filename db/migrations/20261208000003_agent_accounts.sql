-- migrate:up

-- An agent account is a chat model's own memory (the uncensored model's, for one), signed in with a
-- client token. It reads and writes its own space. Of the household it reads only memories tagged
-- agent-readable, and it may add new household tasks (file_task). It can't supersede or retract any
-- household memory or see any person's. People read its space with a client token of its own.
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household', 'agent'));

create function viewer_is_agent() returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = viewer() and a.kind = 'agent')
$$;

create function is_household(owner smallint) returns boolean
language sql stable as $$
  select exists (select 1 from account a where a.id = owner and a.kind = 'household')
$$;

-- Own rows, and a household's for anyone but an agent.
create or replace function viewable(owner smallint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or (is_household(owner) and not viewer_is_agent()))
$$;

drop policy memory_read on memory;
-- An agent also reads the household tasks it filed itself (an insert's returned row must be readable).
create policy memory_read on memory for select using (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and ('agent-readable' = any(tags) or author = viewer()))
);

drop policy memory_write on memory;
create policy memory_write on memory for insert with check (
  viewable(owner) or (viewer_is_agent() and is_household(owner) and kind = 'task' and supersedes is null)
);

-- migrate:down
drop policy memory_write on memory;
create policy memory_write on memory for insert with check (viewable(owner));
drop policy memory_read on memory;
create policy memory_read on memory for select using (viewable(owner));
create or replace function viewable(owner smallint) returns boolean
language sql stable as $$
  select viewer() is not null
     and (owner = viewer() or exists (select 1 from account a where a.id = owner and a.kind = 'household'))
$$;
drop function is_household(smallint);
drop function viewer_is_agent();
-- Fails while an agent account exists; remove its tokens, memories and account first.
alter table account drop constraint account_kind_check;
alter table account add constraint account_kind_check check (kind in ('person', 'household'));
