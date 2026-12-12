#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || ! -d "$1" ]]; then
  echo 'Запуск: bash tests/check-laptop-backup.sh "путь к папке с копией"' >&2
  exit 2
fi
backup=$(cd -- "$1" && pwd)
if [[ ! -d "$backup/tool-photos" ]]; then
  echo 'Проверка остановлена: в папке копии нужен распакованный экспорт tool-photos с исходными путями.' >&2
  exit 2
fi

triplet=false
if [[ -f "$backup/roles.sql" && -f "$backup/schema.sql" && -f "$backup/data.sql" ]]; then
  triplet=true
else
  shopt -s nullglob
  dumps=("$backup"/*.dump "$backup"/*.backup "$backup"/*.sql
    "$backup"/*.dump.gz "$backup"/*.backup.gz "$backup"/*.sql.gz)
  if [[ ${#dumps[@]} != 1 ]]; then
    echo 'Проверка остановлена: нужен один файл .dump, .backup или .sql (в том числе .gz) либо набор roles.sql, schema.sql, data.sql.' >&2
    exit 2
  fi
fi

# Explicitly use the active local Docker endpoint, never a remote Docker context.
context=${DOCKER_CONTEXT:-$(env -u DOCKER_HOST docker context show)}
endpoint=$(env -u DOCKER_HOST -u DOCKER_CONTEXT docker context inspect "$context" --format '{{.Endpoints.docker.Host}}')
case "$endpoint" in
  unix://*|npipe://*) ;;
  *) echo 'Проверка остановлена: выберите локальный Docker Desktop или Docker Engine.' >&2; exit 2 ;;
esac
docker_local() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    docker --host "$endpoint" "$@"
}
scratch=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker_local rm -f -v "$container" >/dev/null; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
if [[ $triplet != true ]]; then
  dump=${dumps[0]}
  if [[ $dump == *.gz ]]; then
    expanded="$scratch/$(basename -- "${dump%.gz}")"
    gzip -dc -- "$dump" > "$expanded"
    dump=$expanded
  fi
fi

# Host files reach the container only as stdin, with no mounts or network.
container=$(docker_local run -d --network none \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:17.12-bookworm -c listen_addresses=)
pg() {
  docker_local exec --user postgres -i "$container" psql -X -v ON_ERROR_STOP=1 -U postgres "$@"
}
ready=false
for ((attempt=0; attempt<60; attempt++)); do
  if docker_local logs "$container" 2>&1 | grep 'PostgreSQL init process complete' >/dev/null &&
    docker_local exec "$container" pg_isready -q -U postgres; then
    ready=true
    break
  fi
  sleep 1
done
if [[ $ready != true ]]; then echo 'Не запустился изолированный PostgreSQL.' >&2; exit 1; fi

pg -d postgres -c 'create database vekont_restore_check' >/dev/null
db=vekont_restore_check
restore_backup() {
  if [[ $triplet == true ]]; then
    {
      cat "$backup/roles.sql"
      printf '\n'
      cat "$backup/schema.sql"
      printf '\nSET session_replication_role = replica;\n'
      cat "$backup/data.sql"
    } | pg -d "$db" --single-transaction -f -
  else
    # pg_dump excludes cluster roles. Supply the 1.2 function owner in this
    # disposable cluster only, preserving ownership and RLS during restore.
    pg -d postgres <<'SQL' || return
create role anon;
create role authenticated;
create role service_role;
create role vekont_history_reader nologin inherit nobypassrls;
grant authenticated to vekont_history_reader with set false;
SQL
    if docker_local exec --user postgres -i "$container" pg_restore --list < "$dump" >/dev/null 2>&1; then
      docker_local exec --user postgres -i "$container" pg_restore --exit-on-error --single-transaction -U postgres -d "$db" < "$dump"
    elif [[ $dump == *.sql ]]; then
      pg -d "$db" --single-transaction -f - < "$dump"
    else
      return 1
    fi
  fi
}
# Restore diagnostics may contain row contents. Keep them out of the report.
if ! restore_backup >/dev/null 2>&1; then
  echo 'Дамп не восстановился в PostgreSQL 17.12. Для полного дампа Supabase может потребоваться локальная Supabase с управляемыми схемами и расширениями.' >&2
  exit 1
fi

# Do not certify a 1.2 dump restored with --no-owner and a superuser
# in place of the RLS-constrained history reader.
if ! pg -d "$db" >/dev/null 2>&1 <<'SQL'
do $$
begin
  if to_regprocedure('public.get_tool_history_participants(uuid)') is not null
     and not exists (
       select 1 from pg_proc p join pg_roles r on r.oid = p.proowner
       where p.oid = to_regprocedure('vekont_private.tool_history_participants(uuid)')
         and r.rolname = 'vekont_history_reader' and not r.rolcanlogin
         and not r.rolsuper and not r.rolbypassrls
         and pg_has_role(r.oid, 'authenticated', 'USAGE')
     ) then
    raise exception 'Unexpected history reader';
  end if;
end $$;
SQL
then
  echo 'Проверка остановлена. Проверьте владельца функции истории и права роли vekont_history_reader в копии 1.2.' >&2
  exit 1
fi

if ! pg -d "$db" -At > "$scratch/inventory.json" 2>/dev/null <<'SQL'
select jsonb_build_object(
  'counts', jsonb_build_object(
    'tools', (select count(*) from public.tools),
    'employees', (select count(*) from public.employees),
    'transfers', (select count(*) from public.transfers),
    'tool_history', (select count(*) from public.tool_history),
    'tool_service_events', (select count(*) from public.tool_service_events)),
  'paths', coalesce((select jsonb_agg(path order by path) from (
    select photo_path as path from public.tools where nullif(btrim(photo_path), '') is not null
    union
    select label_photo_path from public.tools where nullif(btrim(label_photo_path), '') is not null
  ) as refs), '[]'::jsonb));
SQL
then
  echo 'Дамп восстановился, но в нём отсутствуют необходимые таблицы или поля Vekont.' >&2
  exit 1
fi

node --input-type=module - "$backup/tool-photos" "$scratch" <<'JS'
import {createReadStream} from 'node:fs';
import {copyFile, mkdir, readFile, realpath, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {dirname, isAbsolute, join, relative, sep} from 'node:path';

const [, , source, scratch] = process.argv;
const root = await realpath(source);
const {counts, paths} = JSON.parse(await readFile(join(scratch, 'inventory.json'), 'utf8'));
const digest = async file => {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
};

const nonemptyFile = async path => {
  const info = await stat(path);
  return info.isFile() && info.size > 0;
};

let verified = 0;
let failed = 0;
for (const path of paths) {
  try {
    if (path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid object path');
    }
    const original = await realpath(join(root, ...path.split('/')));
    const within = relative(root, original);
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within) ||
        !await nonemptyFile(original)) {
      throw new Error('Object is missing or invalid');
    }
    const restored = join(scratch, 'restored-photos', ...path.split('/'));
    await mkdir(dirname(restored), {recursive: true});
    const expected = await digest(original);
    await copyFile(original, restored);
    if (await digest(restored) !== expected) throw new Error('SHA-256 mismatch');
    verified++;
  } catch {
    failed++;
  }
}
console.log('Строки: ' + JSON.stringify(counts));
console.log('Фото: путей ' + paths.length + ', восстановлено с совпадением SHA-256 ' + verified + ', ошибок ' + failed);
if (paths.length > 0 && failed === 0) {
  console.log('RESTORE CHECK PASSED');
} else {
  console.error('RESTORE CHECK INCOMPLETE');
  process.exitCode = 1;
}
JS
