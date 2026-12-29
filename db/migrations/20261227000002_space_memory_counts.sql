-- migrate:up
-- my_spaces() also counts each space's current memories, for a space the signed-in account reads: their own and the
-- shared spaces they are in. A space the brain owner manages without being in it gets no count, as they can't read it.
drop function my_spaces();
create function my_spaces()
returns table (name text, label text, kind text, role text, manager text, members text[], archived boolean, can_manage boolean, memories int)
language sql stable security definer set search_path = pg_catalog, public as $$
  select * from (
    select a.name, null::text, 'personal', 'own', null::text, array[a.name], false, false,
           (select count(*)::int from current_memory m where m.owner = a.id)
    from account a where a.id = viewer()
    union all
    select s.name, s.label, s.kind,
           case when s.manager = viewer() then 'manager' when is_member(s.id) then 'member' else 'admin' end,
           (select m.name from account m where m.id = s.manager),
           array(select p.name from space_member sm join account p on p.id = sm.member where sm.space = s.id order by p.name collate "C"),
           s.archived_at is not null,
           manages_space(s.id),
           case when is_member(s.id) then (select count(*)::int from current_memory m where m.owner = s.id) end
    from account s
    where s.kind in ('household', 'space') and (is_member(s.id) or manages_space(s.id))
  ) spaces (name, label, kind, role, manager, members, archived, can_manage, memories)
  order by role = 'own' desc, name collate "C"
$$;
revoke all on function my_spaces() from public;
grant execute on function my_spaces() to openbrain_app;

-- migrate:down
drop function my_spaces();
create function my_spaces()
returns table (name text, label text, kind text, role text, manager text, members text[], archived boolean, can_manage boolean)
language sql stable security definer set search_path = pg_catalog, public as $$
  select * from (
    select a.name, null::text, 'personal', 'own', null::text, array[a.name], false, false
    from account a where a.id = viewer()
    union all
    select s.name, s.label, s.kind,
           case when s.manager = viewer() then 'manager' when is_member(s.id) then 'member' else 'admin' end,
           (select m.name from account m where m.id = s.manager),
           array(select p.name from space_member sm join account p on p.id = sm.member where sm.space = s.id order by p.name collate "C"),
           s.archived_at is not null,
           manages_space(s.id)
    from account s
    where s.kind in ('household', 'space') and (is_member(s.id) or manages_space(s.id))
  ) spaces (name, label, kind, role, manager, members, archived, can_manage)
  order by role = 'own' desc, name collate "C"
$$;
revoke all on function my_spaces() from public;
grant execute on function my_spaces() to openbrain_app;
