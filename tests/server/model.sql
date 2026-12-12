-- TEST MODEL ONLY. Not exported from a hosted project. Never deploy this file.
-- The public API matches the fields and RPC calls made by index.html.
create schema fixture;
revoke all on schema fixture from public;
grant usage on schema fixture to authenticated;

create table public.employees (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users,
  name text not null, role text not null check(role in ('admin','foreman','worker')),
  active boolean not null default true
);
create table public.tools (
  id uuid primary key default gen_random_uuid(),
  inventory_number bigint generated always as identity unique,
  created_at timestamptz not null default now(), holder_id uuid references public.employees,
  name text, manufacturer text, model text, serial_number text, serial_note text,
  category text, photo_path text, label_photo_path text, condition text,
  registration_status text not null default 'draft' check(registration_status in ('complete','draft')),
  purchase_date date, warranty_until date, service_due date, notes text,
  check (purchase_date <= warranty_until)
);
create table public.transfers (
  id uuid primary key default gen_random_uuid(), tool_id uuid not null references public.tools,
  sender_id uuid not null references public.employees, recipient_id uuid not null references public.employees,
  previous_holder uuid references public.employees,
  status text not null default 'pending' check(status in ('pending','confirmed','rejected','cancelled')),
  notes text, created_at timestamptz not null default now(), confirmed_at timestamptz
);
create unique index single_pending on public.transfers(tool_id) where status='pending';
create table public.tool_history (
  id uuid primary key default gen_random_uuid(), tool_id uuid not null references public.tools,
  employee_id uuid not null references public.employees, action text not null, details jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);
create table public.tool_service_events (
  id uuid primary key default gen_random_uuid(), tool_id uuid not null references public.tools,
  employee_id uuid not null references public.employees, created_at timestamptz not null default now(),
  status text not null check(status in ('broken','lost','working','service')), notes text not null
);

alter table public.employees enable row level security;
alter table public.tools enable row level security;
alter table public.transfers enable row level security;
alter table public.tool_history enable row level security;
alter table public.tool_service_events enable row level security;
grant select on public.employees, public.tools, public.transfers, public.tool_history,
  public.tool_service_events to authenticated;
grant insert, update on public.tools to authenticated; -- initial 1.1 grants, restricted by the PR migration
grant insert(tool_id, employee_id, status, notes) on public.tool_service_events to authenticated;
create policy self on public.employees for select to authenticated using(user_id=auth.uid() and active);

create function fixture.me() returns uuid language sql stable security invoker set search_path=''
as $$ select id from public.employees where user_id=auth.uid() and active $$;
create function fixture.admin() returns boolean language sql stable security invoker set search_path=''
as $$ select exists(select 1 from public.employees where user_id=auth.uid() and active and role='admin') $$;
create policy inventory on public.tools for select to authenticated using (fixture.me() is not null);
create policy new_card on public.tools for insert to authenticated with check(fixture.admin());
create policy edit_card on public.tools for update to authenticated using(fixture.admin()) with check(fixture.admin());
create policy participants on public.transfers for select to authenticated
  using(fixture.admin() or fixture.me() in (sender_id,recipient_id));
create policy movements on public.tool_history for select to authenticated using(fixture.me() is not null);
create policy service on public.tool_service_events for select to authenticated using(fixture.me() is not null);
create policy service_record on public.tool_service_events for insert to authenticated
  with check(employee_id=fixture.me() and (fixture.admin() or status in ('broken','lost')));

-- Storage API runs its own migrations first. File replacement uses a new object key.
alter table storage.objects enable row level security;
grant select,insert,update,delete on storage.objects to authenticated;
grant select on storage.objects to anon;
create policy photo_read on storage.objects for select to authenticated
  using(bucket_id='tool-photos' and fixture.me() is not null);
create policy photo_upload on storage.objects for insert to authenticated
  with check(bucket_id='tool-photos' and fixture.admin() and split_part(name,'/',1)=fixture.me()::text);

create function fixture.directory() returns table(id uuid,name text,role text)
language sql stable security definer set search_path='' as $$
  select e.id,e.name,e.role from public.employees e where e.active and fixture.me() is not null
$$;
create function public.get_employees() returns table(id uuid,name text,role text)
language sql stable security invoker set search_path='' as $$ select * from fixture.directory() $$;

-- Consistent lock order for independent API requests: tool, transfer, participants.
create function fixture.request(p_tool_id uuid,p_recipient_id uuid,p_notes text) returns uuid
language plpgsql security definer set search_path='' as $$
declare holder uuid; actor uuid; operation uuid;
begin
  select holder_id into strict holder from public.tools where id=p_tool_id for update;
  select id into actor from public.employees where user_id=auth.uid() and active for share;
  if actor is null or (not fixture.admin() and actor is distinct from holder)
     or p_recipient_id=holder or p_recipient_id=actor
     or not exists(select 1 from public.employees where id=p_recipient_id and active for share) then
    raise insufficient_privilege;
  end if;
  insert into public.transfers(tool_id,sender_id,recipient_id,previous_holder,notes)
    values(p_tool_id,actor,p_recipient_id,holder,p_notes) returning id into operation;
  insert into public.tool_history(tool_id,employee_id,action,details)
    values(p_tool_id,actor,'transfer_requested',jsonb_build_object('transfer_id',operation,'from',holder,'to',p_recipient_id));
  return operation;
end $$;

create function fixture.finish(operation uuid,outcome text) returns void
language plpgsql security definer set search_path='' as $$
declare holder uuid; actor uuid; movement public.transfers;
begin
  select holder_id into strict holder from public.tools
    where id=(select tool_id from public.transfers where id=operation) for update;
  select * into strict movement from public.transfers where id=operation for update;
  select id into actor from public.employees where user_id=auth.uid() and active for share;
  if actor is null or movement.status<>'pending' or outcome is null
     or outcome not in ('confirmed','cancelled','rejected') then raise insufficient_privilege; end if;
  if outcome='cancelled' then
    if not fixture.admin() and actor<>movement.sender_id then raise insufficient_privilege; end if;
  elsif actor<>movement.recipient_id then raise insufficient_privilege;
  end if;
  if outcome='confirmed' then
    if holder is distinct from movement.previous_holder
       or not exists(select 1 from public.employees where id=movement.sender_id and active for share) then
      raise insufficient_privilege;
    end if;
    update public.tools set holder_id=actor where id=movement.tool_id;
  end if;
  update public.transfers set status=outcome,confirmed_at=case when outcome='confirmed' then now() end
    where id=operation;
  insert into public.tool_history(tool_id,employee_id,action,details)
    values(movement.tool_id,actor,'transfer_'||outcome,jsonb_build_object('transfer_id',operation));
end $$;
create function public.request_tool_transfer(p_tool_id uuid,p_recipient_id uuid,p_notes text)
returns uuid language sql security invoker set search_path='' as $$
 select fixture.request(p_tool_id,p_recipient_id,p_notes)
$$;
create function public.answer_tool_transfer(p_transfer_id uuid,p_accept boolean)
returns void language sql security invoker set search_path='' as $$
 select fixture.finish(p_transfer_id,case when p_accept then 'confirmed' when not p_accept then 'rejected' end)
$$;
create function public.cancel_tool_transfer(p_transfer_id uuid)
returns void language sql security invoker set search_path='' as $$ select fixture.finish(p_transfer_id,'cancelled') $$;
revoke execute on all functions in schema fixture,public from public,anon;
grant execute on all functions in schema fixture,public to authenticated;
