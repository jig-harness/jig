/** Workflow-run reads and retries for the drive fixture forge. */
export const RUN_FORGE_FIXTURE = `# The default branch's configuration reads only where a test wrote
# \`default-config.json\`. With \`workflow-runs-later.json\`, every workflow-run
# listing after the first answers with it.
if [ "\${1:-}" = "api" ]; then
  case "$*" in
    *contents/.config/jig.yaml*) emit "$F/default-config.json"; exit 0 ;;
    *actions/runs*)
      if [ -f "$F/workflow-runs-later.json" ]; then
        emit "$F/workflow-runs.json"
        mv "$F/workflow-runs-later.json" "$F/workflow-runs.json"
        exit 0
      fi ;;
  esac
fi

# \`gh run view <id> --log-failed\` answers from \`run-<id>.log\`, failing
# without one, as for a run whose log cannot be read. \`gh run rerun <id>\`
# records the id in \`reruns.log\`; with \`rerun-refused\` it is refused the
# way the forge refuses a run it does not re-run, and otherwise the re-run
# passes: every failed check on the head reads successful.
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "view" ]; then
  if [[ " $* " == *" --json "* ]]; then
    if [ -f "$F/retry-witness-sequence" ] && [ -f "$F/reruns.log" ]; then
      count=$(cat "$F/retry-witness-count" 2>/dev/null || echo 0)
      count=$((count + 1)); printf '%s' "$count" > "$F/retry-witness-count"
      if [ "$count" -eq 1 ]; then
        jq '{headSha: .headRefOid, status: "completed", attempt: 1}' "$F/pr-view.json"
      elif [ "$count" -eq 2 ]; then
        jq '{headSha: .headRefOid, status: "in_progress", attempt: 2}' "$F/pr-view.json"
      else
        jq '{headSha: .headRefOid, status: "completed", attempt: 2}' "$F/pr-view.json"
      fi
      exit 0
    fi
    if [ -f "$F/run-\${3:-}.json" ]; then cat "$F/run-\${3:-}.json"; else
      jq '{headSha: .headRefOid, status: "completed", attempt: 1}' "$F/pr-view.json"
    fi
    exit 0
  fi
  log="$F/run-\${3:-}.log"
  [ -f "$log" ] || { echo "gh-stub: no log for run \${3:-}" >&2; exit 1; }
  cat "$log"; exit 0
fi
if [ "\${1:-}" = "run" ] && [ "\${2:-}" = "rerun" ]; then
  printf '%s\\n' "\${3:-}" >> "$F/reruns.log"
  if [ -f "$F/rerun-refused" ]; then
    echo "run \${3:-} cannot be rerun; This workflow run cannot be retried" >&2
    exit 1
  fi
  jq '{headSha: .headRefOid, status: "completed", attempt: 2}' "$F/pr-view.json" > "$F/run-\${3:-}.json"
  [ ! -f "$F/rerun-still-failing" ] || exit 0
  jq '(.check_runs[] | select(.conclusion == "failure")) |= (.conclusion = "success")' "$F/check-runs.json" > "$F/check-runs.json.tmp"
  mv "$F/check-runs.json.tmp" "$F/check-runs.json"
  exit 0
fi

`;

/**
 * The policy branch's reads, \`gh api <path>\` and nothing else: the pull
 * request's base as \`pr-view.json\` names it (else the default branch), and
 * that base's rules, which take changes by pull request only. It runs before
 * the stub's REST pull read, which answers other pull request reads.
 */
export const POLICY_READS = `if [ "$#" -eq 2 ] && [ "$1" = "api" ]; then
  case "$2" in
    repos/*/git/ref/heads/*)
      echo '{"object":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}'
      exit 0 ;;
    repos/*/rules/branches/*)
      echo '[{"type":"pull_request"}]'
      exit 0 ;;
    repos/*/pulls/*[0-9])
      jq -c '{base: {ref: (.baseRefName // "main")}}' "$F/pr-view.json" 2>/dev/null \\
        || echo '{"base":{"ref":"main"}}'
      exit 0 ;;
  esac
fi
`;
