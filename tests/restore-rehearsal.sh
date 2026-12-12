#!/usr/bin/env bash
set -euo pipefail

repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
scratch=$(mktemp -d)
container=
docker_local() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    docker --host=unix:///var/run/docker.sock "$@"
}
cleanup() {
  if [[ -n "$container" ]]; then docker_local rm -f -v "$container" >/dev/null; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

# This container has no external network, ports, or host mounts.
container=$(docker_local run -d --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17.12-bookworm \
  -c listen_addresses=)
pg() {
  docker_local exec -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres "$@"
}
for ((attempt=0; attempt<60; attempt++)); do
  if docker_local exec "$container" pg_isready -q -U postgres &&
    docker_local logs "$container" 2>&1 | grep -q 'PostgreSQL init process complete'; then
    break
  fi
  sleep 1
done
pg -d postgres -c "select current_setting('server_version')"
pg -d postgres <<'SQL'
create role anon;
create role authenticated;
create role service_role;
create role vekont_deployer createrole nosuperuser nobypassrls;
grant authenticated to vekont_deployer with admin option;
create database vekont_source;
create database vekont_restored owner vekont_deployer;
SQL

pg -d vekont_source <<'SQL'
create schema auth;
create function auth.uid() returns uuid language sql stable as
  'select nullif(current_setting(''fixture.uid'', true), '''')::uuid';
grant usage on schema auth to authenticated;
create table employees (id uuid primary key, user_id uuid, name text, active boolean);
create table tools (
  id uuid primary key default gen_random_uuid(), holder_id uuid, created_at timestamptz default now(),
  name text, manufacturer text, model text, serial_number text, serial_note text, category text,
  photo_path text, label_photo_path text, condition text, registration_status text,
  purchase_date date, warranty_until date, service_due date, notes text
);
create table transfers (id integer primary key, tool_id uuid references tools, status text);
create table tool_history (tool_id uuid references tools, employee_id uuid references employees, details jsonb);
create table tool_service_events (tool_id uuid references tools, employee_id uuid references employees, status text);
grant select on tools, employees, tool_history, tool_service_events to authenticated;
grant insert, update on tools to authenticated;
alter table employees enable row level security;
alter table tools enable row level security;
alter table tool_history enable row level security;
alter table tool_service_events enable row level security;
create policy employee_self on employees for select to authenticated using (user_id = auth.uid());
create policy tool_read on tools for select to authenticated using (true);
create policy tool_write on tools for update to authenticated using
  (auth.uid() = '00000000-0000-0000-0000-000000000001');
create policy history_read on tool_history for select to authenticated using (true);
create policy service_read on tool_service_events for select to authenticated using (true);
insert into employees values ('00000000-0000-0000-0000-000000000011',
  '00000000-0000-0000-0000-000000000001', 'Тестовый сотрудник', true);
insert into tools (id, name, holder_id, photo_path, label_photo_path) values (
  '00000000-0000-0000-0000-000000000021', 'Тестовый инструмент',
  '00000000-0000-0000-0000-000000000011', 'fixture/tool.png', 'fixture/label.png');
insert into transfers values (1, '00000000-0000-0000-0000-000000000021', 'confirmed');
insert into tool_history values
  ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000011', '{}');
insert into tool_service_events values
  ('00000000-0000-0000-0000-000000000021', '00000000-0000-0000-0000-000000000011', 'working');
SQL

mkdir -p "$scratch/source/fixture" "$scratch/restored"
cp "$repo/icon-180.png" "$scratch/source/fixture/tool.png"
cp "$repo/icon-192.png" "$scratch/source/fixture/label.png"
docker_local exec "$container" pg_dump -U postgres -Fc -d vekont_source > "$scratch/vekont.dump"
(
  cd "$scratch/source"
  sha256sum fixture/tool.png fixture/label.png > "$scratch/photos.sha256"
  tar -cf "$scratch/photos.tar" -T <(printf '%s\n' fixture/tool.png fixture/label.png)
)
docker_local exec -i "$container" pg_restore --exit-on-error --single-transaction --no-owner \
  --role=vekont_deployer -U postgres -d vekont_restored < "$scratch/vekont.dump"
tar -xf "$scratch/photos.tar" -C "$scratch/restored"

snapshot() {
  pg -d "$1" -At <<'SQL'
select jsonb_build_object(
 'employees', (select jsonb_agg(e order by id) from employees e),
 'tools', (select jsonb_agg(t order by id) from tools t),
 'transfers', (select jsonb_agg(t order by id) from transfers t),
 'history', (select jsonb_agg(h order by tool_id, employee_id) from tool_history h),
 'service', (select jsonb_agg(s order by tool_id, employee_id) from tool_service_events s));
SQL
}
snapshot vekont_source > "$scratch/baseline"
snapshot vekont_restored > "$scratch/actual"
cmp "$scratch/baseline" "$scratch/actual"

pg -d vekont_restored -At <<'SQL' > "$scratch/photo-refs"
select photo_path as path from tools where photo_path is not null
union
select label_photo_path from tools where label_photo_path is not null
order by path;
SQL
verify_photos() (
  cd "$scratch/restored"
  while IFS= read -r path; do [[ -f "$path" ]] || return 1; done < "$scratch/photo-refs"
  sha256sum --strict --check "$scratch/photos.sha256"
)
verify_photos
mv "$scratch/restored/fixture/label.png" "$scratch/label.png"
if verify_photos; then echo 'Missing photo was not detected' >&2; exit 1; fi
cp "$repo/icon-512.png" "$scratch/restored/fixture/label.png"
if verify_photos >/dev/null 2>&1; then echo 'Incorrect photo was not detected' >&2; exit 1; fi
mv "$scratch/label.png" "$scratch/restored/fixture/label.png"
verify_photos
echo 'DATABASE AND PHOTO RESTORE PASSED (synthetic data)'

mkdir "$scratch/laptop-backup"
cp "$scratch/vekont.dump" "$scratch/laptop-backup/vekont.dump"
cp -R "$scratch/source" "$scratch/laptop-backup/tool-photos"
bash "$repo/tests/check-laptop-backup.sh" "$scratch/laptop-backup"
gzip "$scratch/laptop-backup/vekont.dump"
rm "$scratch/laptop-backup/tool-photos/fixture/label.png"
if bash "$repo/tests/check-laptop-backup.sh" "$scratch/laptop-backup" > "$scratch/incomplete.log" 2>&1; then
  echo 'Laptop checker accepted a backup with a missing photo' >&2
  exit 1
fi
grep -Fq 'RESTORE CHECK INCOMPLETE' "$scratch/incomplete.log"

release_acl() {
  pg -d vekont_restored -At <<'SQL'
select jsonb_build_object(
  'table', (select relacl from pg_class where oid = 'public.tools'::regclass),
  'columns', (select jsonb_object_agg(attname, attacl) from pg_attribute
    where attrelid = 'public.tools'::regclass and attnum > 0 and attacl is not null),
  'rpc', to_regprocedure('public.get_tool_history_participants(uuid)') is not null,
  'schema', to_regnamespace('vekont_private') is not null,
  'reader', exists (select 1 from pg_roles where rolname = 'vekont_history_reader')
);
SQL
}
release_acl > "$scratch/acl-before"
migration=20261205152734_protect_tool_transfers_and_history.sql
pg -d vekont_restored -c 'set role vekont_deployer' -f - < "$repo/supabase/migrations/$migration"
snapshot vekont_restored > "$scratch/actual"
cmp "$scratch/baseline" "$scratch/actual"
pg -d vekont_restored <<'SQL'
set role authenticated;
set fixture.uid = '00000000-0000-0000-0000-000000000001';
do $$
begin
  if has_column_privilege('authenticated', 'public.tools', 'holder_id', 'UPDATE') or
     has_column_privilege('authenticated', 'public.tools', 'holder_id', 'INSERT') then
    raise exception 'Direct holder write allowed';
  end if;
  if (select count(*) from public.get_tool_history_participants('00000000-0000-0000-0000-000000000021')) <> 1 then
    raise exception 'History participants missing';
  end if;
end
$$;
update public.tools set service_due = '2027-01-15';
SQL
snapshot vekont_restored > "$scratch/before-rollback"
if cmp -s "$scratch/baseline" "$scratch/before-rollback"; then
  echo 'Expected a write between migration and rollback' >&2
  exit 1
fi
pg -d vekont_restored -c 'set role vekont_deployer' -f - < "$repo/supabase/rollback/$migration"
snapshot vekont_restored > "$scratch/actual"
cmp "$scratch/before-rollback" "$scratch/actual"
release_acl > "$scratch/acl-after"
cmp "$scratch/acl-before" "$scratch/acl-after"
verify_photos
echo 'RELEASE MIGRATION AND ROLLBACK PASSED (including write made after migration)'

# A PostgreSQL archive does not contain cluster roles. Also exercise backups
# made after 1.2, including the owner and ACLs of the RLS history function.
pg -d vekont_source -f - < "$repo/supabase/migrations/$migration"
mkdir "$scratch/after-release"
cp -R "$scratch/source" "$scratch/after-release/tool-photos"
docker_local exec "$container" pg_dump -U postgres -Fc -d vekont_source > "$scratch/after-release/vekont.dump"
bash "$repo/tests/check-laptop-backup.sh" "$scratch/after-release"
echo 'POST-MIGRATION BACKUP PASSED'

mkdir "$scratch/no-owner"
cp -R "$scratch/source" "$scratch/no-owner/tool-photos"
docker_local exec "$container" pg_dump -U postgres --no-owner -Fp -d vekont_source > "$scratch/no-owner/vekont.sql"
if bash "$repo/tests/check-laptop-backup.sh" "$scratch/no-owner" > "$scratch/no-owner.log" 2>&1; then
  echo 'Laptop checker accepted a 1.2 history function owned by a superuser' >&2
  exit 1
fi
grep -Fq 'vekont_history_reader' "$scratch/no-owner.log"
echo 'INCORRECT HISTORY OWNER DETECTED'
