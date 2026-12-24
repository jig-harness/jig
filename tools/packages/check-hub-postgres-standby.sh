#!/usr/bin/env bash
# Checks on real containers that the standby of start-hub-postgres.sh catches
# up after it lost its connection while the primary wrote past several WAL
# segments and checkpoints (#5112): stops the standby, ends its connection,
# writes, starts it again, and requires a new connection streaming
# synchronously and a synchronous commit that returns. Exits 0 when it does,
# 1 otherwise, with both servers' logs printed before the pair is removed.
#
# Usage: check-hub-postgres-standby.sh [path to a start-hub-postgres.sh]
# (default: the one beside this file, so an older copy can be compared).
# Environment: as start-hub-postgres.sh; HUB_POSTGRES_NAME defaults to a name
# of this process (jig-hub-standby-check-<pid>), and a name given must belong
# to this run alone: the check refuses to start when one of its containers
# exists, and removes the pair under that name at its end. Each Docker call is
# bounded, so a hung server or Docker ends the check too.
set -euo pipefail

script="${1:-$(dirname "$0")/start-hub-postgres.sh}"
export HUB_POSTGRES_NAME="${HUB_POSTGRES_NAME:-jig-hub-standby-check-$$}"
name=$HUB_POSTGRES_NAME
primary="$name-primary"
standby="$name-standby"
owner=hub_owner
database=jig_hub_test
deadline="${HUB_POSTGRES_DEADLINE_SECONDS:-60}"

# bounded <seconds> <command...>: the command, stopped after <seconds>.
bounded() {
  local seconds=$1
  shift
  timeout -k 5 "$seconds" "$@"
}

for existing in "$primary" "$standby" "$name"; do
  if bounded 30 docker inspect "$existing" >/dev/null 2>&1; then
    echo "$existing already exists; this check removes only what it started" >&2
    exit 1
  fi
done
finish() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    echo "FAILED (exit $status); pg_stat_replication: $(replication)" >&2
    for container in "$primary" "$standby"; do
      echo "--- docker logs --tail 30 $container" >&2
      bounded 30 docker logs --tail 30 "$container" >&2 || true
    done
  fi
  bounded 30 docker unpause "$standby" >/dev/null 2>&1 || true
  bounded 60 docker rm -f "$primary" "$standby" >/dev/null 2>&1 || true
  bounded 30 docker network rm "$name" >/dev/null 2>&1 || true
  exit "$status"
}
trap finish EXIT

on_primary() {
  bounded 60 docker exec -e PGCONNECT_TIMEOUT=5 "$primary" \
    psql -U "$owner" -d "$database" -v ON_ERROR_STOP=1 -At "$@"
}
replication() {
  on_primary -c "select application_name||'|'||state||'|'||sync_state from pg_stat_replication" 2>&1 || true
}
sender() {
  on_primary -c "select pid from pg_stat_replication where application_name = 'sb'"
}
failed() {
  echo "FAIL: $1" >&2
  exit 1
}
# until_within <what> <command...>: polls the command until it succeeds.
until_within() {
  local what=$1 end=$((SECONDS + deadline))
  shift
  until "$@"; do
    if [ "$SECONDS" -ge "$end" ]; then failed "no $what after ${deadline}s"; fi
    sleep 1
  done
}

bounded 300 bash "$script" >/dev/null
on_primary -qc "create table standby_check (v text)"

# The standby stops where it is and its connection ends, as when it is starved
# or its network drops. Without the standby, a synchronous commit would wait,
# so these writes commit locally only.
old=$(sender)
[ -n "$old" ] || failed "the standby had no connection before it was stopped"
bounded 30 docker pause "$standby" >/dev/null
on_primary -qc "select pg_terminate_backend($old)" >/dev/null
sender_gone() { [ -z "$(sender)" ]; }
until_within "end of the standby's connection" sender_gone
first=$(on_primary -c "select pg_walfile_name(pg_current_wal_lsn())")
for round in 1 2 3 4; do
  on_primary -q -c "set synchronous_commit = local" \
    -c "insert into standby_check select repeat(md5(g::text), 30) from generate_series(1, 20000) g" \
    -c "select pg_switch_wal()" -c "checkpoint" >/dev/null
  echo "round $round: WAL at $(on_primary -c "select pg_walfile_name(pg_current_wal_lsn())")" >&2
done
oldest=$(on_primary -c "select min(name) from pg_ls_waldir() where name ~ '^[0-9A-F]{24}$'")
echo "the standby stopped in $first; the oldest segment left on the primary is $oldest" >&2
bounded 30 docker unpause "$standby" >/dev/null

streaming_again() {
  local now
  now=$(sender)
  [ -n "$now" ] && [ "$now" != "$old" ] && [ "$(replication)" = "sb|streaming|sync" ]
}
until_within "new connection of the standby streaming synchronously" streaming_again

# A commit that waits for the standby longer than the bound is cancelled with
# a warning (it stays committed locally), so the warning is the failure.
started=$SECONDS
if ! out=$(on_primary -c "set synchronous_commit = on" -c "set statement_timeout = '20s'" \
  -c "insert into standby_check values ('after')" 2>&1) || [[ $out == *WARNING* ]]; then
  failed "a commit did not return after the standby came back: $out"
fi
echo "OK: the standby caught up (sb|streaming|sync) and a commit returned in $((SECONDS - started))s"
