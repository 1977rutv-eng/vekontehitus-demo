#!/usr/bin/env bash
# Optional VFS workaround for low-disk Linux amd64 runners. Requires crane,
# Python 3 and the local Docker Engine. Does not alter the Docker driver.
set -euo pipefail
image=registry-1.docker.io/supabase/storage-api@sha256:57bb8e5ac1da1b4f2517dfafbcaa312a12cc6c8a4ccfead026252e98424202be
local_docker() {
  env -u DOCKER_HOST -u DOCKER_CONTEXT -u DOCKER_TLS -u DOCKER_TLS_VERIFY -u DOCKER_CERT_PATH \
    docker --host=unix:///var/run/docker.sock "$@"
}
[[ $(local_docker info --format '{{.Architecture}}') == x86_64 ]] || exit 1
if local_docker image inspect vekont-test/storage:1.98.7 >/dev/null 2>&1; then
  echo 'Local test image already present. No changes made.'
  exit 0
fi
# Retain the original Node runtime, native modules, JS bundles and migrations.
# Omit compiler files, TypeScript sources, docs, tests and source maps.
crane export "$image" - | python3 -c '
import sys, tarfile
with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as src, tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as dst:
    for obj in src:
        n = obj.name.lstrip("./")
        if n.startswith("app/"):
            if n.endswith((".md", ".ts", ".map", ".tsx")) or any(d in n for d in ("/docs/", "/test/", "/tests/")):
                continue
        elif n in ("usr/local/bin/node", "usr/local/bin/docker-entrypoint.sh"):
            pass
        elif n.startswith(("bin/", "etc/", "lib/", "usr/bin/", "usr/lib/", "tmp", "var/", "dev/", "root/")):
            if n.startswith(("usr/lib/gcc", "usr/lib/python", "usr/bin/g++", "usr/bin/ld", "usr/bin/x86_64",
                             "usr/bin/python", "usr/bin/gcc", "usr/libexec")) or n.endswith(".a"):
                continue
        else:
            continue
        dst.addfile(obj, src.extractfile(obj) if obj.isfile() else None)
' | local_docker import --change 'WORKDIR /app' --change 'ENV VERSION=1.98.7' \
        --change 'ENTRYPOINT ["docker-entrypoint.sh"]' --change 'CMD ["node","dist/start/server.js"]' \
        - vekont-test/storage:1.98.7
