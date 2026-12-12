#!/usr/bin/env bash
# No project ref, remote connection, secrets, host mounts or published ports.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
docker_local() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    docker --host=unix:///var/run/docker.sock "$@"
}
db_image=postgres:17.12-bookworm@sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7
auth_image=supabase/gotrue:v2.199.0@sha256:85c8323c05854ba911a8b2968c513e7e1b4cf7ebf75a30124ae923e7127cf01f
rest_image=postgrest/postgrest:v14.18@sha256:c7cd7e265a85b05248abf53f4473fcec7e327c282d0bd0cf60f1551996d09fcf
storage_image=supabase/storage-api:v1.98.7@sha256:4d72e2a446855a8c5e9c91b5772b39a28e9f492ef032bb30f2bb9e9749efca6f
if [[ ${1:-} == --compact-storage ]]; then
  storage_image=$(docker_local image inspect vekont-test/storage:1.98.7 --format '{{.Id}}')
elif [[ $# != 0 ]]; then
  echo 'Usage: bash tests/server/run.sh [--compact-storage]' >&2
  exit 2
fi
containers=()
cleanup() {
  for ((i=${#containers[@]}-1;i>=0;i--)); do
    docker_local rm -fv "${containers[i]}" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT
launch() {
  local name=$1 id
  shift
  id=$(docker_local run -d "$@")
  containers+=("$id")
  printf -v "$name" '%s' "$id"
}
pw=$(openssl rand -hex 24)
secret=$(openssl rand -hex 40)
token() {
  JWT="$secret" node -e '
    const part = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const payload = part({alg:"HS256",typ:"JWT"})+"."+part({role:process.argv[1],iss:"supabase",exp:Math.floor(Date.now()/1000)+3600});
    console.log(payload+"."+require("crypto").createHmac("sha256",process.env.JWT).update(payload).digest("base64url"));
  ' "$1"
}
anon=$(token anon)
service=$(token service_role)
launch db --network none -e POSTGRES_PASSWORD="$pw" -e POSTGRES_DB=source "$db_image" -c listen_addresses=127.0.0.1
net="container:$db"
pg() { docker_local exec -i "$db" psql -X -q -U postgres -v ON_ERROR_STOP=1 "$@"; }
for ((i=0;i<60;i++)); do
  if docker_local exec "$db" pg_isready -h 127.0.0.1 -q -U postgres; then break; fi
  sleep 1
done
pg -d source -v pw="$pw" < bootstrap.sql
run_js() { docker_local exec -i -e SERVICE="$service" -e ANON="$anon" -e PASS="$pw" "$storage" node --input-type=module - "$@"; }
start_api() {
  local target=$1
  launch auth --network "$net" -e GOTRUE_API_HOST=127.0.0.1 -e GOTRUE_API_PORT=9999 \
    -e API_EXTERNAL_URL=http://127.0.0.1:9999 -e GOTRUE_SITE_URL=http://127.0.0.1:9999 \
    -e GOTRUE_DB_DRIVER=postgres -e GOTRUE_DB_DATABASE_URL="postgres://supabase_auth_admin:$pw@127.0.0.1:5432/$target" \
    -e GOTRUE_JWT_ADMIN_ROLES=service_role -e GOTRUE_JWT_AUD=authenticated \
    -e GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated -e GOTRUE_JWT_SECRET="$secret" \
    -e GOTRUE_EXTERNAL_EMAIL_ENABLED=true -e GOTRUE_DISABLE_SIGNUP=true -e GOTRUE_MAILER_AUTOCONFIRM=true "$auth_image"
  launch storage --network "$net" -e ANON_KEY="$anon" -e SERVICE_KEY="$service" -e AUTH_JWT_SECRET="$secret" \
    -e DATABASE_URL="postgres://supabase_storage_admin:$pw@127.0.0.1:5432/$target" \
    -e STORAGE_PUBLIC_URL=http://127.0.0.1:5000 -e FILE_SIZE_LIMIT=5242880 -e STORAGE_BACKEND=file \
    -e GLOBAL_S3_BUCKET=local -e FILE_STORAGE_BACKEND_PATH=/var/lib/storage -e TENANT_ID=local \
    -e REGION=local -e ENABLE_IMAGE_TRANSFORMATION=false "$storage_image"
  launch rest --network "$net" -e PGRST_DB_URI="postgres://authenticator:$pw@127.0.0.1:5432/$target" \
    -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=anon -e PGRST_JWT_SECRET="$secret" "$rest_image" postgrest
  run_js <<'JS'
import {setTimeout as delay} from 'node:timers/promises';
for(const path of ['9999/health','5000/status','3000/']){
  for(let n=0;n<40;n++){
    const r=await fetch('http://127.0.0.1:'+path,{redirect:'error',signal:AbortSignal.timeout(2000)}).catch(()=>null);
    if(r?.ok)break;
    if(n===39)throw Error('API not ready: '+path);
    await delay(500);
  }
}
JS
}
start_api source
echo 'Local Auth, Storage and PostgREST ready'
migration=20261205152734_protect_tool_transfers_and_history.sql
pg -d source < claims.sql
pg -d source < model.sql
pg -d source < "../../supabase/migrations/$migration"
pg -d source -c "notify pgrst,'reload schema'"
# A role with only default privileges must not be dropped from the audit.
pg -d source -c 'create role fixture_defaults; alter default privileges for role fixture_defaults in schema public grant insert on tables to authenticated'
inventory() {
  # Only the disposable cluster gets a full, fingerprinted one-page inventory.
  sed -e 's/false AS show_review_fingerprints/true AS show_review_fingerprints/' \
      -e 's/least(page_size,100)/100000/' \
      -e "s/'public','vekont_private'/'public','vekont_private','fixture'/" \
      ../../docs/schema-audit/vekont-schema-export.sql | pg -d "$1" -At
}
inventory source | grep -F 'acl|default_acl:public:' | grep -F '"privilege": "INSERT"' >/dev/null
echo 'Test model, PR migration and schema inventory ready'
docker_local exec -i "$storage" sh -c "cat > /tmp/0.png" < ../../icon-180.png
docker_local exec -i "$storage" sh -c "cat > /tmp/1.png" < ../../icon-192.png
run_js seed < api.mjs
pg -d source <<'SQL'
insert into public.employees(user_id,name,role,active)
select id,split_part(email,'@',1),
  case split_part(email,'@',1) when 'admin' then 'admin' when 'foreman' then 'foreman' else 'worker' end,
  email <> 'retired@example.test'
from auth.users where email <> 'unlinked@example.test';
SQL
run_js before < api.mjs
pg -d source <<'SQL'
update employees set active=false where name='revoked';
-- Simulate an outdated pending operation on a separate synthetic tool.
update tools set holder_id=(select id from employees where name='third') where name='saw';
SQL
run_js revoked < api.mjs
race() {
  pg -d source < race.sql &
  local blocker=$!
  for ((i=0;i<30;i++)); do
    if [[ $(pg -d source -Atc "select count(*) from pg_locks where locktype='advisory' and objid=12871 and granted") == 1 ]]; then break; fi
    sleep 0.1
  done
  if ((i==30)); then echo "Missing database lock" >&2; exit 1; fi
  run_js "$1" < api.mjs
  wait "$blocker"
}
race requests
pg -d source -c 'alter table tool_history add constraint simulate_unavailable check (false) not valid'
run_js atomic < api.mjs
pg -d source -c 'alter table tool_history drop constraint simulate_unavailable'
race decisions
run_js export < api.mjs
docker_local exec "$storage" cat /tmp/objects.json | docker_local exec -i "$db" sh -c 'cat > /tmp/objects.json'
# Drop the entire API tier, including the first file backend. Keep the PG
# cluster for roles only. No volumes are shared with the new Storage service.
docker_local rm -fv "$rest" "$storage" "$auth" >/dev/null
containers=("$db")
snapshot() { pg -d "$1" -At < snapshot.sql | sha256sum; }
before=$(snapshot source)
catalog=$(inventory source | sha256sum)
pg -d postgres -c 'create database restored'
docker_local exec "$db" pg_dump -U postgres -Fc --exclude-table-data=storage.objects source |
  docker_local exec -i "$db" pg_restore -U postgres --single-transaction --exit-on-error -d restored
[[ $(snapshot restored) == "$before" ]] || { echo 'Snapshot mismatch' >&2; exit 1; }
[[ $(inventory restored | sha256sum) == "$catalog" ]] || { echo 'Schema / ACL mismatch' >&2; exit 1; }
echo 'PASS pg_dump / pg_restore, catalog, ACLs, application rows, accounts and private bucket'
start_api restored
docker_local exec "$db" cat /tmp/objects.json | docker_local exec -i "$storage" sh -c 'cat > /tmp/objects.json'
run_js restored < api.mjs
