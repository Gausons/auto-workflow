#!/usr/bin/env bash
set -euo pipefail
export PATH=/opt/node/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 077

[[ $EUID == 0 ]] || exit 64
if [[ $# == 2 && $1 =~ ^[0-9a-f]{40}$ && $2 =~ ^sha256:[0-9a-f]{64}$ ]]; then
  revision=$1
  digest=$2
  image="ghcr.io/gausons/auto-workflow@$digest"
elif [[ $# == 1 && $1 =~ ^[0-9a-f]{40}$ ]]; then
  revision=$1
  digest=''
  image="auto-workflow:$revision"
else
  exit 64
fi
base=/opt/auto-workflow
data=/var/lib/auto-workflow
exec 9>/run/lock/auto-workflow-deploy.lock
flock -w 900 9

archive=''
previous_container=''
legacy=false
stopped=false
created=false
previous_policy='unless-stopped'

# Called indirectly by the EXIT trap.
# shellcheck disable=SC2317,SC2329
recover() {
  result=$?
  trap - EXIT
  if [[ -n $archive ]]; then rm -f "$archive"; fi
  if [[ $result != 0 && $stopped == true ]]; then
    if [[ $created == true ]]; then docker rm -f auto-workflow || true; fi
    if [[ -n $previous_container ]]; then
      docker rename "$previous_container" auto-workflow
      docker update --restart="$previous_policy" auto-workflow > /dev/null
      docker start auto-workflow > /dev/null
    elif [[ $legacy == true ]]; then
      systemctl start auto-workflow
    fi
    echo 'Deployment failed; previous service restored. Database was not reverted; inspect the backup before data recovery.' >&2
  fi
  exit "$result"
}
trap 'recover' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

if [[ -n $digest ]]; then
  docker pull "$image"
else
  archive=$(mktemp /var/tmp/auto-workflow-image.XXXXXX)
  cat > "$archive"
  docker load --input "$archive"
fi
[[ $(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image") == "$revision" ]]
[[ $(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image") == linux/amd64 ]]
# Never mount production data during import validation.
docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  "$image" node --import tsx --input-type=module -e 'await import("./src/database.ts"); await import("./src/issueSources/preload.ts");'

# Initial database import is an explicit maintenance operation, never an ordinary release.
[[ -f $data/POSTGRES_MIGRATED ]] || { echo "Complete and verify the initial PostgreSQL cutover first." >&2; exit 1; }
# Production releases require the separately provisioned persistent PostgreSQL service.
[[ $(docker inspect --format '{{.State.Health.Status}}' auto-workflow-postgres) == healthy ]]
docker network inspect auto-workflow > /dev/null

# Estimate the uncompressed backup before stopping either deployment type.
# Use available blocks, excluding filesystem space reserved for root.
database_kib=$(docker exec -u postgres auto-workflow-postgres psql -X -At -v ON_ERROR_STOP=1 -U postgres -d auto_workflow \
  -c 'SELECT (pg_database_size(current_database()) + 1023) / 1024')
files_kib=$(du -skc "$data/runtime" "$data/tenants" /etc/auto-workflow/auto-workflow.env | awk 'END {print $1}')
available_kib=$(df -Pk "$base/backups" | awk 'END {print $4}')
# Accept decimal values only and keep the sum within signed shell arithmetic.
kib_pattern='^(0|[1-9][0-9]{0,16})$'
if [[ ! $database_kib =~ $kib_pattern || $database_kib == 0 || ! $files_kib =~ $kib_pattern || ! $available_kib =~ $kib_pattern ]]; then
  echo 'Invalid backup size or free space measurement.' >&2
  exit 1
fi
required_kib=$((database_kib + files_kib))
if (( available_kib <= required_kib )); then
  printf 'Insufficient backup space in %s/backups (available %s KiB, estimated backup %s KiB).\n' \
    "$base" "$available_kib" "$required_kib" >&2
  exit 1
fi

backup=$(mktemp -d "$base/backups/$(date -u +%Y%m%dT%H%M%SZ)-${revision}.XXXXXX")
if docker container inspect auto-workflow > /dev/null 2>&1; then
  previous_policy=$(docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' auto-workflow)
  printf '%s\n' "$(docker inspect --format '{{.Config.Image}}' auto-workflow)" > "$backup/PREVIOUS_IMAGE"
  docker stop --time 20 auto-workflow > /dev/null
  # Rename before recording the stopped state, so recovery always has a valid name.
  previous_container="auto-workflow-previous-$(basename "$backup")"
  if ! docker rename auto-workflow "$previous_container"; then
    docker start auto-workflow > /dev/null
    previous_container=''
    exit 1
  fi
  stopped=true
  docker update --restart=no "$previous_container" > /dev/null
elif systemctl is-active --quiet auto-workflow; then
  legacy=true
  stopped=true
  readlink -f "$base/current" > "$backup/PREVIOUS_RELEASE"
  systemctl stop auto-workflow
else
  echo 'Expected an existing container or legacy service; refusing an ambiguous migration.' >&2
  exit 1
fi

# Stop the application writer before backing up PostgreSQL.
docker exec -u postgres auto-workflow-postgres pg_dump -U postgres -d auto_workflow -Fc > "$backup/postgres.dump"
cp -a /etc/auto-workflow/auto-workflow.env "$backup/"
tar -czf "$backup/runtime-and-tenants.tar.gz" -C "$data" runtime tenants

# Node parses the mounted dotenv file; Docker --env-file does not unquote values.
# Fixed process variables override deployment-specific values in the mounted file.
docker create --name auto-workflow --restart unless-stopped --init \
  --user "$(id -u auto-workflow):$(id -g auto-workflow)" \
  --read-only --tmpfs /tmp:rw,nosuid,nodev,size=128m --cap-drop ALL --security-opt no-new-privileges \
  --log-opt max-size=10m --log-opt max-file=3 \
  --network auto-workflow --publish 127.0.0.1:4173:4173 \
  --mount "type=bind,src=$data,dst=$data" \
  --mount "type=bind,src=$data/runtime,dst=/app/.workflow-data" \
  --mount type=bind,src=/etc/auto-workflow,dst=/run/config,readonly \
  --env HOST=0.0.0.0 --env PORT=4173 --env NODE_ENV=production \
  --env DATABASE_DRIVER=postgres --env PGHOST=auto-workflow-postgres \
  --env PGDATABASE=auto_workflow --env PGUSER=auto_workflow --env PGPORT=5432 \
  --env "TENANT_ENV_DIR=$data/tenants" \
  --env "CODEX_WORKSPACE_DIR=$data/workspace" --env LOCAL_EXECUTION_ENABLED=false --env ACP_ENABLED=false \
  --env CODEX_EXECUTABLE=/nonexistent/codex \
  "$image" > /dev/null
created=true
docker start auto-workflow > /dev/null
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec auto-workflow node scripts/deploy/container-health.mjs; then
    if [[ $legacy == true ]]; then systemctl disable auto-workflow; fi
    printf '%s\n' "$image" > "$base/DOCKER_IMAGE"
    stopped=false
    printf 'Deployed container %s\nBackup: %s\n' "$image" "$backup"
    exit 0
  fi
  sleep 2
done
echo 'Container health checks failed.' >&2
exit 1
