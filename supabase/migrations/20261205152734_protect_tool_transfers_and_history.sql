begin;

-- Browser clients keep the existing admin-only editor policy. The transfer
-- RPC runs as its table owner and remains responsible for changing holders.
revoke insert, update on public.tools from authenticated;
revoke insert (holder_id, created_at), update (holder_id, created_at)
  on public.tools from authenticated;
grant insert (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
), update (
  name, manufacturer, model, serial_number, serial_note, category, photo_path,
  label_photo_path, condition, registration_status, purchase_date, warranty_until,
  service_due, notes
) on public.tools to authenticated;

create schema vekont_private;
revoke all on schema vekont_private from public, anon, authenticated;
grant usage on schema vekont_private to authenticated;

-- The existing employee directory only includes active people. Expose historical
-- names for the requested tool without granting broader access to employee rows.
create function vekont_private.tool_history_participants(p_tool_id uuid)
returns table (id uuid, name text)
language sql stable security definer
set search_path = ''
as $$
  with participants(employee_id) as (
    select t.holder_id from public.tools t where t.id = p_tool_id
    union
    select h.employee_id from public.tool_history h where h.tool_id = p_tool_id
    union
    select s.employee_id from public.tool_service_events s where s.tool_id = p_tool_id
    union
    select tr.sender_id from public.transfers tr where tr.tool_id = p_tool_id
    union
    select tr.recipient_id from public.transfers tr where tr.tool_id = p_tool_id
  )
  select e.id, e.name
  from participants p
  join public.employees e on e.id = p.employee_id
  where exists (
    select 1 from public.employees me where me.user_id = auth.uid() and me.active
  );
$$;

revoke all on function vekont_private.tool_history_participants(uuid) from public, anon, authenticated;
grant execute on function vekont_private.tool_history_participants(uuid) to authenticated;

create function public.get_tool_history_participants(p_tool_id uuid)
returns table (id uuid, name text)
language sql stable security invoker
set search_path = ''
as $$
  select p.id, p.name
  from public.tools t
  cross join lateral vekont_private.tool_history_participants(t.id) p
  where t.id = p_tool_id;
$$;

revoke all on function public.get_tool_history_participants(uuid) from public, anon, authenticated;
grant execute on function public.get_tool_history_participants(uuid) to authenticated;

commit;
