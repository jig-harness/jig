#!/usr/bin/env bash
# Starts a disposable PostgreSQL primary and one synchronous standby in Docker
# and prints the owner connection URL, and nothing else, on stdout.
#
# The Hub's PostgreSQL adapter refuses to start unless a synchronous standby
# is connected, so a single server cannot run the installed walkthrough
# (tools/packages/hub-program.test.ts). The script exits 1 unless
# pg_stat_replication shows the standby as synchronous. Data lives in tmpfs, so
# every run is fresh. Existing containers are never removed.
#
# Environment: HUB_POSTGRES_VERSION (image tag, default 18-alpine),
# HUB_POSTGRES_NAME (container and network name prefix, default
# jig-hub-postgres), HUB_POSTGRES_PORT (override Docker's automatic host
# port allocation), HUB_POSTGRES_DEADLINE_SECONDS (each wait, default 60),
# HUB_POSTGRES_PULL_SECONDS (each pull try, 1 to 300, default 30).
#
# A registry refuses a pull now and then, so the script pulls an image it does
# not have itself: at most 3 tries, 10 and then 20 seconds apart, each try
# bounded, about two minutes in all. It starts nothing unless a try succeeds,
# and the containers never pull on their own.
set -euo pipefail

version="${HUB_POSTGRES_VERSION:-18-alpine}"
image="postgres:$version"
name="${HUB_POSTGRES_NAME:-jig-hub-postgres}"
port="${HUB_POSTGRES_PORT:-}"
deadline="${HUB_POSTGRES_DEADLINE_SECONDS:-60}"
pull_seconds="${HUB_POSTGRES_PULL_SECONDS:-30}"
primary="$name-primary"
standby="$name-standby"
# The cluster superuser is the database owner and is not named postgres, so
# nothing that uses the URL may assume that name.
owner=hub_owner
database=jig_hub_test

log() { echo "$@" >&2; }
error() {
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::error::$1" >&2; else log "$1"; fi
}

# A tag, optionally pinned by digest: nothing that names another registry.
if [[ ! $version =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}(@sha256:[0-9a-f]{64})?$ ]]; then
  error "HUB_POSTGRES_VERSION must be a tag, optionally with @sha256:<digest>: $version"
  exit 1
fi
if [[ ! $pull_seconds =~ ^[1-9][0-9]{0,2}$ ]] || [ "$pull_seconds" -gt 300 ]; then
  error "HUB_POSTGRES_PULL_SECONDS must be whole seconds from 1 to 300: $pull_seconds"
  exit 1
fi
removal="docker rm -f $primary $standby; docker network rm $name"

for existing in "$primary" "$standby" "$name"; do
  if docker inspect "$existing" >/dev/null 2>&1; then
    log "$existing already exists; remove the old pair first:"
    log "  $removal"
    exit 1
  fi
done

fail() {
  error "$1"
  if [ -n "${2:-}" ]; then log "the last answer was: $2"; fi
  for container in "$primary" "$standby"; do
    log "--- docker logs --tail 50 $container"
    docker logs --tail 50 "$container" >&2 || true
  done
  log "The containers are left for inspection; remove them with:"
  log "  $removal"
  exit 1
}

# wait_for <what> <container> <expected> <psql args...>: polls until the query
# prints exactly <expected> ("" accepts any success). The last answer, psql's
# own error included, is reported at the deadline.
wait_for() {
  local what=$1 container=$2 expected=$3 out="" end
  shift 3
  end=$((SECONDS + deadline))
  while [ "$SECONDS" -lt "$end" ]; do
    if out=$(docker exec -e PGCONNECT_TIMEOUT=5 "$container" psql -U "$owner" -d "$database" -Atc "$@" 2>&1); then
      if [ -z "$expected" ] || [ "$out" = "$expected" ]; then return 0; fi
    fi
    sleep 0.5
  done
  fail "timed out after ${deadline}s waiting for $what" "$out"
}

# bounded <seconds> <command...>: runs the command, stopped after <seconds>
# (killed 5 seconds later if it ignores the stop). A stopped command exits
# 124 or 137. Where timeout(1) is missing, perl forks the command and sends
# the same signals: an alarm sent to the command itself would not stop a Go
# program such as the Docker CLI, which ignores SIGALRM.
bounded() {
  local seconds=$1
  shift
  if command -v timeout >/dev/null; then
    timeout -k 5 "$seconds" "$@"
  else
    perl -e '
      my $seconds = shift;
      my $stopped = 0;
      defined(my $child = fork) or die "fork: $!\n";
      unless ($child) { exec @ARGV or die "$ARGV[0]: $!\n" }
      $SIG{ALRM} = sub {
        $stopped = 1;
        kill "TERM", $child;
        $SIG{ALRM} = sub { kill "KILL", $child };
        alarm 5;
      };
      alarm $seconds;
      waitpid $child, 0;
      exit 124 if $stopped;
      exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
    ' "$seconds" "$@"
  fi
}

# pull_image: pulls $image unless Docker has it, retrying a refused or
# stalled try; exits 1 after the last one.
pull_image() {
  local tries=3 try=1 pause=10 status
  if bounded "$pull_seconds" docker image inspect "$image" >/dev/null 2>&1; then return 0; fi
  while :; do
    log "pull $try of $tries of $image"
    status=0
    bounded "$pull_seconds" docker pull "$image" >&2 || status=$?
    if [ "$status" -eq 0 ]; then return 0; fi
    case $status in
      124 | 137) log "pull $try of $tries exited $status (timed out after ${pull_seconds}s)" ;;
      *) log "pull $try of $tries exited $status" ;;
    esac
    if [ "$try" -ge "$tries" ]; then break; fi
    log "trying again in ${pause}s"
    sleep "$pause"
    try=$((try + 1))
    pause=$((pause * 2))
  done
  error "could not pull $image after $tries tries; nothing was started"
  exit 1
}

pull_image
# The standby streams through the physical replication slot sb, which
# pg_basebackup creates and -R names in its settings: the primary keeps every
# WAL segment the standby has not received yet, also while it is disconnected
# or behind. Without the slot a checkpoint removed such a segment, the standby
# could never catch up, and as the one synchronous standby it stopped every
# commit (#5112). Data and WAL live in tmpfs, in the runner's memory: Docker
# gives the mount no size, so the kernel's default of half the memory applies
# (8 of 16 GB on a public repository's ubuntu-latest). max_slot_wal_keep_size
# lets a checkpoint keep at most 1 GB of WAL for a standby that is behind;
# max_wal_size (1 GB by default) is only a target for when checkpoints start,
# so the primary's WAL is usually below 2 GB and only briefly above it, and
# leaves room for the data. A standby that falls further behind loses its slot
# (wal_status lost) and the failed shard says so, rather than the tmpfs filling.
# The server keeps its statistics on every database in shared memory, and the
# storage tests make one for each test.
docker network create "$name" >&2
docker run -d --name "$primary" --network "$name" -p "127.0.0.1:$port:5432" \
  -e POSTGRES_USER="$owner" -e POSTGRES_DB="$database" \
  -e POSTGRES_HOST_AUTH_METHOD=trust --tmpfs /var/lib/postgresql --shm-size 256m \
  --pull=never "$image" -c wal_level=replica -c max_wal_senders=5 \
  -c max_slot_wal_keep_size=1GB >&2 ||
  fail "could not start the primary"
# Docker chooses and binds the host port together when the port is omitted.
if ! binding=$(docker port "$primary" 5432/tcp) || [[ ! $binding =~ ^127\.0\.0\.1:[0-9]+$ ]]; then
  fail "could not read the primary's published loopback port" "$binding"
fi
port="${binding##*:}"

# The image's init phase listens on the socket only; a TCP query on 127.0.0.1
# succeeds only once the real server is up.
wait_for "the primary to accept TCP queries" "$primary" "" "select 1" -h 127.0.0.1
docker exec "$primary" sh -c 'echo "host replication all all trust" >> "$PGDATA/pg_hba.conf"' >&2
docker exec "$primary" psql -U "$owner" -d "$database" -qc "select pg_reload_conf()" >&2

docker run -d --name "$standby" --network "$name" --tmpfs /var/lib/postgresql \
  --user postgres --entrypoint sh --pull=never "$image" -c \
  "mkdir -p -m 700 /var/lib/postgresql/d && pg_basebackup --create-slot --slot=sb -h $primary -U $owner -D /var/lib/postgresql/d -R -d 'host=$primary user=$owner application_name=sb' && exec postgres -D /var/lib/postgresql/d" >&2 ||
  fail "could not start the standby"
wait_for "the standby to accept queries" "$standby" "" "select 1"

docker exec "$primary" psql -U "$owner" -d "$database" -qc "alter system set synchronous_standby_names='FIRST 1 (sb)'" >&2
docker exec "$primary" psql -U "$owner" -d "$database" -qc "select pg_reload_conf()" >&2
wait_for "the standby to be synchronous" "$primary" "sb|sync" \
  "select application_name||'|'||sync_state from pg_stat_replication"

echo "postgres://$owner@127.0.0.1:$port/$database"
