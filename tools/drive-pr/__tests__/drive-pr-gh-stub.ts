/** Shared drive-pr fixture commands. The fake `gh` reads each test's state from `DRIVE_PR_FIXTURES`. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { PULL_DOCUMENT_JQ } from "./drive-pr-pull-document.ts";
import { QUERY_FIXTURE_CASE } from "./drive-pr-query-fixture.ts";
import { POLICY_READS, RUN_FORGE_FIXTURE } from "./drive-pr-run-forge.ts";

const SCRIPTS = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr",
);
const BOARD_ANSWER_JQ = join(import.meta.dir, "fixtures", "board-answer.jq");
const CORRUPT_STATE_SCRIPT = join(
  import.meta.dir,
  "fixtures",
  "corrupt-state.ts",
);
const DRIVE_STATE_SCRIPT = join(SCRIPTS, "drive-state.ts");

function buildGhStubSource(): string {
  return `#!/usr/bin/env bash
set -euo pipefail
# One line per call a script makes, for a probe that checks each one was
# traced, and every argument of it for a probe that checks what it read.
if [ -n "\${DRIVE_PR_STUB_GH_LOG:-}" ] && [ -z "\${DRIVE_PR_STUB_GH_NESTED:-}" ]; then
  printf '%s\\n' "\${1:-} \${2:-}" >> "$DRIVE_PR_STUB_GH_LOG"
fi
if [ -n "\${DRIVE_PR_STUB_GH_ARGS:-}" ] && [ -z "\${DRIVE_PR_STUB_GH_NESTED:-}" ]; then
  printf '%s\\n' "$*" >> "$DRIVE_PR_STUB_GH_ARGS"
fi
export DRIVE_PR_STUB_GH_NESTED=1

validate_flags() {
  # Model gh's flag parser before any fixture response. A newly misspelled
  # production flag must fail even when a canned API response exists.
  local command="\${1:-} \${2:-}"
  local requires_json=0
  local json_fields=''
  local allowed=''
  local is_api=0
  case "$command" in
    'pr view') allowed=' --json -q --jq --repo ' ; shift 2 ; requires_json=1 ;;
    'pr checks') allowed=' --json -q --jq --repo ' ; shift 2 ; requires_json=1 ;;
    'pr ready') allowed=' --repo --undo ' ; shift 2 ;;
    'pr edit') allowed=' --repo --add-label --remove-label --body-file --title ' ; shift 2 ;;
    'repo view') allowed=' --json -q --jq ' ; shift 2 ; requires_json=1 ;;
    'run view') allowed=' --log-failed --repo --json ' ; shift 2 ;;
    'run rerun') allowed=' --failed --repo ' ; shift 2 ;;
    *)
      if [[ "\${1:-}" == api ]]; then
        allowed=' -X --method -f -F --input -q --jq --paginate --slurp -H --header --hostname --cache -i --include '
        is_api=1
        shift
      else
        echo "gh-stub: unknown command: $*" >&2; return 2
      fi ;;
  esac
  local needs_value=0
  local value_flag=''
  local has_positional=0
  local selector=''
  local argument
  for argument in "$@"; do
    if [[ "$needs_value" -eq 1 ]]; then
      [[ -n "$argument" && "$argument" != --* ]] || { echo "gh: missing flag value" >&2; return 2; }
      if [[ "$value_flag" == --json ]]; then json_fields="$argument"; fi
      needs_value=0; continue
    fi
    case "$argument" in
      -*)
        case "$allowed" in
          *" $argument "*) ;;
          *) echo "gh: unknown flag: $argument" >&2; return 2 ;;
        esac
        case "$argument" in --paginate|--slurp|--undo|-i|--include|--log-failed|--failed) ;; *) needs_value=1; value_flag="$argument" ;; esac ;;
      *)
        [[ -n "$argument" ]] || { echo 'gh: empty positional argument' >&2; return 2; }
        selector="$argument"
        has_positional=$(( has_positional + 1 )) ;;
    esac
  done
  [[ "$needs_value" -eq 0 ]] || { echo 'gh: missing flag value' >&2; return 2; }
  if [[ "$requires_json" -eq 1 ]]; then
    case "$command:$json_fields" in
      'pr checks:name,bucket,state'|'repo view:owner,name'|'repo view:owner,name,url'|'repo view:nameWithOwner'|'repo view:nameWithOwner,defaultBranchRef'|\\
      'pr view:number'|'pr view:state'|'pr view:headRefOid'|'pr view:mergeable'|\\
      'pr view:baseRefName'|'pr view:baseRefName,url'|'pr view:state,isDraft'|\\
      'pr view:labels'|'pr view:state,headRefOid,labels'|\\
      'pr view:state,headRefOid,baseRefOid'|'pr view:state,headRefOid,baseRefOid,baseRefName'|\\
      'pr view:state,baseRefName,headRefName,headRefOid'|\\
      'pr view:state,headRefName,headRepositoryOwner,headRepository'|'pr view:state,headRefName,headRepositoryOwner,headRepository,url'|\\
      'pr view:state,headRefName,title,body'|\\
      'pr view:state,headRefOid,mergeable,mergeStateStatus,isDraft,labels'|\\
      'pr view:state,isDraft,headRefOid,mergeable,mergeStateStatus,baseRefName,headRefName,baseRefOid'|\\
      'pr view:state,isDraft,headRefOid,mergeable,mergeStateStatus,baseRefName,headRefName,baseRefOid,createdAt') ;;
      *) echo "gh: unexpected --json projection: $json_fields" >&2; return 2 ;;
    esac
  fi
  if [[ "$is_api" -eq 1 && "$has_positional" -ne 1 ]]; then
    echo "gh-stub: gh api requires exactly one endpoint" >&2; return 2
  fi
  if [[ "$is_api" -eq 0 && "$has_positional" -gt 1 ]]; then
    echo "gh: accepts at most 1 arg(s), received $has_positional" >&2; return 2
  fi
  if [[ "$is_api" -eq 0 ]]; then
    case "$command:$json_fields" in
      'pr view:number')
        [[ -z "\${DRIVE_PR_FIXTURES:-}" ]] || printf '%s\\n' "\${selector:-}" >> "$DRIVE_PR_FIXTURES/number-selectors"
        [[ "$has_positional" -eq 0 || "$selector" == 'feature-branch' || "$selector" =~ /pull/999$ ]] || { echo "gh: no pull request found for: $selector" >&2; return 1; } ;;
      'repo view:owner,name'|'repo view:owner,name,url'|'repo view:nameWithOwner'|'repo view:nameWithOwner,defaultBranchRef')
        [[ "$has_positional" -eq 0 ]] || { echo "gh: unexpected selector: $selector" >&2; return 2; } ;;
      'run view:'|'run view:headSha,status,attempt'|'run rerun:')
        [[ "$has_positional" -eq 1 && "$selector" =~ ^[0-9]+$ ]] || { echo "gh: expected a run id, got: $selector" >&2; return 2; } ;;
      *)
        [[ "$has_positional" -eq 1 && "$selector" == 999 ]] || { echo "gh: expected PR selector 999, got: $selector" >&2; return 2; } ;;
    esac
  fi
  return 0
}
validate_flags "$@" || exit $?

F="\${DRIVE_PR_FIXTURES:?fixture dir not set}"
if [ -f "$F/rate-limited" ] && { [ "\${1:-} \${2:-}" != "repo view" ] || [ "$(< "$F/rate-limited")" = all ]; }; then
  echo "GraphQL: API rate limit exceeded for user ID 1." >&2; exit 1
fi
gh_kind="\${1:-} \${2:-}"
filter=""
json_fields=""
query=""
slurp=0
paginate=0
has_input=0
prev=""
for a in "$@"; do
  case "$prev" in
    --jq|-q) filter="$a" ;;
    --json) json_fields="$a" ;;
    -f|-F)
      if [[ "$a" == query=* ]]; then
        query="\${a#query=}"
        [[ "$query" == *"query DispatchBoard"* ]] || printf '%s' "$query" > "$F/last-graphql-query.txt"
      fi ;;
  esac
  case "$a" in
    --slurp) slurp=1 ;;
    --paginate) paginate=1 ;;
    --input) has_input=1 ;;
  esac
  prev="$a"
done

# The board query (merge-facts.ts), no head read: board.json, else fixtures/board-answer.jq.
if [[ "$query" == *"query DispatchBoard"* ]]; then
  if [ -f "$F/board.json" ]; then cat "$F/board.json"; else jq -c -f ${JSON.stringify(BOARD_ANSWER_JQ)} "$F/pr-view.json"; fi; exit 0
fi

# Closing-reference check (lib/closing-references.ts): the pull request's
# description, branch and forge closing issues, from pr-view.json.
if [[ "$query" == *"query DriveClosingReferences"* ]]; then
  jq -c '{data:{repository:{nameWithOwner:(.nameWithOwner // "example-org/example-repo"),pullRequest:{body:(.body // ""),headRefName:(.headRefName // "feature/ENG-9999-probe"),closingIssuesReferences:{pageInfo:{hasNextPage:((.closingIssuesReferencesPageNext // false) == true)},nodes:(.closingIssuesReferences // [])}}}}}' "$F/pr-view.json"
  exit 0
fi

# Stall mode, for probing a deadline.
if [ -n "\${DRIVE_PR_STUB_HANG:-}" ]; then
  hang=1
  if [ -n "\${DRIVE_PR_STUB_HANG_ON:-}" ]; then
    hang=0
    for a in "$@"; do
      case "$a" in *"$DRIVE_PR_STUB_HANG_ON"*) hang=1 ;; esac
    done
  fi
  if [ "$hang" -eq 1 ]; then
    sleep "$DRIVE_PR_STUB_HANG" >/dev/null 2>&1
    exit 0
  fi
fi

# Real \`gh\` refuses \`--slurp\` together with \`--jq\`/\`--template\`.
if [ "$slurp" -eq 1 ] && [ -n "$filter" ]; then
  echo "the \\\`--slurp\\\` option is not supported with \\\`--jq\\\` or \\\`--template\\\`" >&2
  exit 1
fi

PROJECTION='with_entries(select(.key as $key | ($fields | split(",") | index($key)) != null))'

emit() {
  if [[ "$gh_kind" == 'pr view' || "$gh_kind" == 'repo view' ]]; then
    if [ -n "$filter" ]; then
      jq -r --arg fields "$json_fields" "$PROJECTION | ($filter)" "$1"; return
    fi
    if [ "$slurp" -eq 1 ]; then
      local body
      body=$(jq -c --arg fields "$json_fields" "$PROJECTION" "$1")
      printf '[%s]' "$body"
    else
      jq -c --arg fields "$json_fields" "$PROJECTION" "$1"
    fi
    return
  fi
  if [ "$slurp" -eq 1 ]; then
    local body; body=$(< "$1"); printf '[%s]' "$body"
  elif [ -n "$filter" ]; then
    jq -r "$filter" "$1"
  else
    cat "$1"
  fi
}

# Answer a 502 while the count in file $1 is above zero, spending one per call.
fail_counted() {
  [ -f "$1" ] || return 0
  local left
  left=$(< "$1")
  [ "$left" -gt 0 ] || return 0
  printf '%s' "$(( left - 1 ))" > "$1"
  echo 'gh: HTTP 502: Bad Gateway' >&2
  exit 1
}

# Evaluate all pr-view fixture hooks in-process (both for direct \`gh pr view\`
# and for REST \`repos/*/pulls/<N>\` reads, avoiding recursive \`$0\` forks).
# Sets pr_view_file or pr_view_literal on return 0; returns non-zero on failure.
pr_view_file=""
pr_view_literal=""
resolve_pr_view_hooks() {
  local is_inner="$1"
  local view_filter="$2"
  shift 2
  pr_view_file="$F/pr-view.json"
  pr_view_literal=""
  local a n passes wants_state wants_head has_state has_q

  for a in "$@"; do
    case "$a" in
      *isDraft*)
        n=0
        [ -f "$F/opening-reads" ] && n=$(< "$F/opening-reads")
        printf '%s' "$(( n + 1 ))" > "$F/opening-reads" ;;
    esac
  done

  if [ "$is_inner" -eq 0 ] && [ "\${1:-} \${2:-}" = "pr view" ]; then
    for a in "$@"; do
      case "$a" in
        state,isDraft,headRefOid,mergeable,mergeStateStatus,baseRefName,headRefName,baseRefOid|state,isDraft,headRefOid,mergeable,mergeStateStatus,baseRefName,headRefName,baseRefOid,createdAt|state,headRefOid,baseRefOid|state,headRefOid,baseRefOid,baseRefName)
          printf '%s\\n' "$*" >> "$F/graphql-pull-reads" ;;
      esac
    done
  fi

  if [ -f "$F/no-mergeability" ]; then
    for a in "$@"; do
      case "$a" in
        *mergeable*) echo 'Unknown JSON field: "mergeable"' >&2; return 1 ;;
      esac
    done
  fi

  if [ -f "$F/transient-failure" ]; then
    echo "gh-stub: simulated transient network failure" >&2; return 1
  fi

  if [ -f "$F/recovery-snapshot-timeout" ] && [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "view" ] &&
    jq -e 'last.event == "unlabeled"' "$F/timeline.json" >/dev/null; then
    rm "$F/recovery-snapshot-timeout"
    echo "gh-stub: simulated recovery snapshot timeout" >&2
    return 124
  fi

  has_state=""
  has_q=""
  for a in "$@"; do
    [ "$a" = "state" ] && has_state=1
    [ "$a" = "-q" ] && has_q=1
  done
  if [ -n "$has_state" ] && [ -n "$has_q" ]; then
    n=0
    [ -f "$F/live-probes" ] && n=$(< "$F/live-probes")
    printf '%s' "$(( n + 1 ))" > "$F/live-probes"
  fi

  if [ -f "$F/live-probe-fails" ] && [ -n "$has_state" ]; then
    echo "gh-stub: simulated liveness-probe failure" >&2; return 1
  fi

  if [ -f "$F/snapshot-unreadable" ]; then
    for a in "$@"; do
      case "$a" in
        *,*) echo "gh-stub: simulated snapshot read failure" >&2; return 1 ;;
      esac
    done
  fi

  if [ -f "$F/live-probe-closed-always" ] && [ -n "$view_filter" ] && [ -n "$has_state" ]; then
    pr_view_literal='CLOSED'; return 0
  fi

  if [ -f "$F/live-probe-closed-once" ] && [ -n "$view_filter" ] && [ -n "$has_state" ]; then
    if [ ! -f "$F/live-probe-closed-used" ]; then
      : > "$F/live-probe-closed-used"
      pr_view_literal='CLOSED'; return 0
    fi
  fi

  if [ -f "$F/state-changes-after" ]; then
    wants_state=0
    for a in "$@"; do
      case "$a" in state|state,*|*,state|*,state,*) wants_state=1 ;; esac
    done
    if [ "$wants_state" -eq 1 ]; then
      n=0
      [ -f "$F/state-reads" ] && n=$(< "$F/state-reads")
      n=$(( n + 1 ))
      printf '%s' "$n" > "$F/state-reads"
      if [ "$n" -gt "$(< "$F/state-changes-after")" ]; then
        pr_view_file="$F/pr-view-state-changed.json"; return 0
      fi
    fi
  fi

  if [ -f "$F/head-moves-after" ]; then
    wants_head=0
    for a in "$@"; do
      case "$a" in
        *headRefOid*|*isDraft*) wants_head=1 ;;
        state) [ -z "$view_filter" ] && wants_head=1 ;;
      esac
    done
    if [ "$wants_head" -eq 1 ]; then
      n=0
      [ -f "$F/head-reads" ] && n=$(< "$F/head-reads")
      n=$(( n + 1 ))
      printf '%s' "$n" > "$F/head-reads"
      if [ "$n" -gt "$(< "$F/head-moves-after")" ]; then
        pr_view_file="$F/pr-view-moved.json"; return 0
      fi
    fi
  fi

  for a in "$@"; do
    if [ "$a" = "state,headRefOid,labels" ]; then
      : > "$F/hold-read-seen"
      passes=0
      [ -f "$F/hold-read-passes" ] && passes=$(< "$F/hold-read-passes")
      if [ "$passes" -gt 0 ]; then
        printf '%s' "$(( passes - 1 ))" > "$F/hold-read-passes"
      else
        fail_counted "$F/hold-read-fails"
      fi
    fi
  done

  if [ -f "$F/dirty-on-final-verify" ]; then
    for a in "$@"; do
      if [ "$a" = "state,headRefOid,labels" ]; then
        n=0
        [ -f "$F/final-verify-reads" ] && n=$(< "$F/final-verify-reads")
        n=$(( n + 1 ))
        printf '%s' "$n" > "$F/final-verify-reads"
        if [ "$n" -eq 2 ]; then
          echo "an edit landed during final verification" > leftover-final-verify.txt
        fi
      fi
    done
  fi

  if [ -f "$F/dirty-after-reads" ]; then
    wants_head=0
    for a in "$@"; do case "$a" in *headRefOid*|*isDraft*) wants_head=1 ;; esac; done
    if [ "$wants_head" -eq 1 ]; then
      n=0
      [ -f "$F/head-reads" ] && n=$(< "$F/head-reads")
      n=$(( n + 1 ))
      printf '%s' "$n" > "$F/head-reads"
      if [ "$n" -gt "$(< "$F/dirty-after-reads")" ]; then
        echo "an edit no round shipped, landed mid-run" > leftover-midrun.txt
      fi
    fi
  fi

  if [ -f "$F/commit-after-reads" ]; then
    wants_head=0
    for a in "$@"; do case "$a" in *headRefOid*|*isDraft*) wants_head=1 ;; esac; done
    if [ "$wants_head" -eq 1 ]; then
      n=0
      [ -f "$F/head-reads" ] && n=$(< "$F/head-reads")
      n=$(( n + 1 ))
      printf '%s' "$n" > "$F/head-reads"
      if [ "$n" -gt "$(< "$F/commit-after-reads")" ] && [ ! -f "$F/commit-after-reads-done" ]; then
        touch "$F/commit-after-reads-done"
        echo "an unreviewed commit, landed mid-run" > unreviewed-midrun.txt
        git add -A >/dev/null 2>&1
        git commit -qm "unreviewed local commit, landed mid-run" --no-verify >/dev/null 2>&1
      fi
    fi
  fi

  if [ -f "$F/pr-view-unreadable-after" ]; then
    wants_head=0
    for a in "$@"; do case "$a" in *headRefOid*) wants_head=1 ;; esac; done
    if [ "$wants_head" -eq 1 ]; then
      n=0
      [ -f "$F/head-reads" ] && n=$(< "$F/head-reads")
      n=$(( n + 1 ))
      printf '%s' "$n" > "$F/head-reads"
      if [ "$n" -gt "$(< "$F/pr-view-unreadable-after")" ]; then
        echo "gh-stub: simulated unreadable pr view" >&2
        return 1
      fi
    fi
  fi

  if [ -f "$F/pr-closes-before-mark-ready" ]; then
    for a in "$@"; do
      if [ "$a" = "state,isDraft" ]; then
        pr_view_literal=$'{"state":"MERGED","isDraft":true}\\n'; return 0
      fi
    done
  fi

  if [ -f "$F/draft-flip-before-record-only-read" ]; then
    for a in "$@"; do
      if [ "$a" = "state,isDraft" ]; then
        pr_view_literal=$'{"state":"OPEN","isDraft":true}\\n'; return 0
      fi
    done
  fi

  if [ -f "$F/mid-pass-draft-flip" ]; then
    for a in "$@"; do
      if [ "$a" = "state,isDraft" ]; then
        pr_view_literal=$'{"state":"OPEN","isDraft":true}\\n'; return 0
      fi
    done
  fi

  if [ -f "$F/draft-after-live-state-reads" ]; then
    for a in "$@"; do
      if [ "$a" = "state,headRefOid,mergeable,mergeStateStatus,isDraft,labels" ]; then
        n=0
        [ -f "$F/live-state-reads" ] && n=$(< "$F/live-state-reads")
        n=$(( n + 1 ))
        printf '%s' "$n" > "$F/live-state-reads"
        if [ "$n" -gt "$(< "$F/draft-after-live-state-reads")" ]; then
          jq '.isDraft = true' "$F/pr-view.json" > "$F/pr-view.json.tmp" && mv "$F/pr-view.json.tmp" "$F/pr-view.json"
        fi
      fi
    done
  fi

  if [ -f "$F/malformed-isdraft-on-live-state-reads" ]; then
    for a in "$@"; do
      if [ "$a" = "state,headRefOid,mergeable,mergeStateStatus,isDraft,labels" ]; then
        jq 'del(.isDraft)' "$F/pr-view.json" > "$F/pr-view.json.tmp" && mv "$F/pr-view.json.tmp" "$F/pr-view.json"
      fi
    done
  fi
  return 0
}
${POLICY_READS}
# REST pull read: \`gh api -i repos/{owner}/{repo}/pulls/<N>\`.
rest_pr=""
if [ "\${1:-}" = "api" ]; then
  for a in "$@"; do
    case "$a" in
      repos/*/pulls/*)
        rest_n="\${a##*/pulls/}"
        case "$rest_n" in ''|*[!0-9]*) ;; *) rest_pr="$rest_n" ;; esac ;;
    esac
  done
fi
if [ -n "$rest_pr" ]; then
  rest_read=(--json state -q .state)
  rest_fields="state"
  rest_filter=".state"
  rest_doc=0
  for a in "$@"; do
    case "$a" in
      "X-Drive-Pr-Caller: recheck")
        rest_read=(--json state); rest_fields="state"; rest_filter="" ;;
      "X-Drive-Pr-Caller: snapshot")
        rest_fields="state,isDraft,headRefOid,mergeable,mergeStateStatus,baseRefName,headRefName,baseRefOid,createdAt"
        rest_read=(--json "$rest_fields"); rest_filter=""; rest_doc=1 ;;
      "X-Drive-Pr-Caller: still-on-head")
        rest_fields="state,headRefOid,baseRefOid,baseRefName"
        rest_read=(--json "$rest_fields"); rest_filter=""; rest_doc=1 ;;
    esac
  done
  if [ -n "\${DRIVE_PR_STUB_GH_TIMES:-}" ]; then
    for a in "$@"; do
      if [ "$a" = "X-Drive-Pr-Caller: snapshot" ]; then
        if [ -n "\${EPOCHREALTIME:-}" ]; then
          printf '%s000\\n' "\${EPOCHREALTIME/./}" >> "$DRIVE_PR_STUB_GH_TIMES"
        else
          perl -MTime::HiRes=time -e 'printf "%.0f\\n", time * 1_000_000_000' >> "$DRIVE_PR_STUB_GH_TIMES"
        fi
      fi
    done
  fi
  for a in "$@"; do
    if [ "$a" = "X-Drive-Pr-Caller: snapshot" ] && [ -f "$F/snapshot-unreadable" ]; then
      printf '%s\\n' "$*" >> "$F/snapshot-reads"
      printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'
      echo "gh: HTTP 502" >&2
      exit 1
    fi
  done
  rest_etag=""
  rest_caller=""
  if [ "$rest_doc" -eq 1 ] && [ -f "$F/pull-etag" ]; then
    rest_etag=$(< "$F/pull-etag")
    for a in "$@"; do
      case "$a" in "X-Drive-Pr-Caller: "*) rest_caller="\${a#X-Drive-Pr-Caller: }" ;; esac
    done
    for a in "$@"; do
      if [ "$a" = "If-None-Match: $rest_etag" ]; then
        printf '304 %s\\n' "$rest_caller" >> "$F/pull-reads"
        printf 'HTTP/2.0 304 Not Modified\\r\\nEtag: %s\\r\\n\\r\\n' "$rest_etag"
        echo 'gh: HTTP 304' >&2
        exit 1
      fi
    done
  fi
  if [ "$rest_pr" != 999 ]; then
    printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'
    exit 1
  fi
  rest_rc=0
  resolve_pr_view_hooks 1 "$rest_filter" pr view "$rest_pr" "\${rest_read[@]}" || rest_rc=$?
  if [ "$rest_rc" -ne 0 ]; then
    printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'
    exit 1
  fi
  if [ "$rest_doc" -eq 1 ]; then
    if [ -n "$pr_view_literal" ]; then
      rest_body=$(printf '%s' "$pr_view_literal" | jq -c '${PULL_DOCUMENT_JQ}') || {
        printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'; exit 1
      }
    else
      rest_body=$(jq -c --arg fields "$rest_fields" 'with_entries(select(.key as $key | ($fields | split(",") | index($key)) != null)) | (${PULL_DOCUMENT_JQ})' "$pr_view_file") || {
        printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'; exit 1
      }
    fi
    if [ -n "$rest_etag" ]; then
      printf '200 %s\\n' "$rest_caller" >> "$F/pull-reads"
      printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\nEtag: %s\\r\\n\\r\\n%s' "$rest_etag" "$rest_body"
      exit 0
    fi
    printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n%s' "$rest_body"
    exit 0
  fi
  if [ -n "$pr_view_literal" ]; then
    rest_view=$(< "$F/pr-view.json") 2>/dev/null || rest_view=''
    rest_body=$(jq -nc --arg st "$pr_view_literal" --arg view "$rest_view" \\
      '(try ($st | fromjson) catch null) as $value | (if ($value | type) == "object" then $value.state // "" else $st end) as $state
       | ($view | try (fromjson.headRefOid // "") catch "") as $head
       | {state: (if $state == "OPEN" then "open"
                  elif ($state == "CLOSED" or $state == "MERGED") then "closed"
                  else ($state | ascii_downcase) end),
          merged: ($state == "MERGED"), head: {sha: $head}}') || {
      printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'; exit 1
    }
  elif [ "$pr_view_file" = "$F/pr-view.json" ]; then
    rest_body=$(jq -c \\
      '(.state // "") as $state | (.headRefOid // "") as $head
       | {state: (if $state == "OPEN" then "open"
                  elif ($state == "CLOSED" or $state == "MERGED") then "closed"
                  else ($state | ascii_downcase) end),
          merged: ($state == "MERGED"), head: {sha: $head}}' "$pr_view_file") || {
      printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'; exit 1
    }
  else
    rest_view=$(< "$F/pr-view.json") 2>/dev/null || rest_view=''
    rest_body=$(jq -c --arg view "$rest_view" \\
      '(.state // "") as $state | ($view | try (fromjson.headRefOid // "") catch "") as $head
       | {state: (if $state == "OPEN" then "open"
                  elif ($state == "CLOSED" or $state == "MERGED") then "closed"
                  else ($state | ascii_downcase) end),
          merged: ($state == "MERGED"), head: {sha: $head}}' "$pr_view_file") || {
      printf 'HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n'; exit 1
    }
  fi
  printf 'HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n%s' "$rest_body"
  exit 0
fi

delete_id=""
patch_id=""
prev=""
for a in "$@"; do
  case "$prev" in
    -X|--method)
      if [ "$a" = "DELETE" ]; then delete_id="pending"; fi
      if [ "$a" = "PATCH" ]; then patch_id="pending"; fi ;;
  esac
  case "$a" in
    */issues/comments/*)
      if [ "$delete_id" = "pending" ]; then delete_id="\${a##*/}"; fi
      if [ "$patch_id" = "pending" ]; then patch_id="\${a##*/}"; fi ;;
  esac
  prev="$a"
done
if [ -n "$delete_id" ] && [ "$delete_id" != "pending" ]; then
  if [ -f "$F/dirty-on-delete" ]; then
    echo "an edit no round shipped, landed during the DELETE" > leftover-delete.txt
  fi
  printf '%s\\n' "$delete_id" >> "$F/deleted.jsonl"
  exit 0
fi

if [ "$has_input" -eq 1 ]; then
  if [ -f "$F/fail-summary-post" ]; then exit 1; fi
  if [ -f "$F/dirty-on-post" ]; then
    echo "an edit no round shipped, landed during the POST" > leftover-post.txt
  fi
  if [ -f "$F/corrupt-state-on-post" ]; then
    "${process.execPath}" ${JSON.stringify(CORRUPT_STATE_SCRIPT)} "\${DRIVE_PR_STATE_DIR:?}" 999
  fi
  tmp_input=$(mktemp)
  cat > "$tmp_input"
  if [ -n "$patch_id" ] && [ "$patch_id" != "pending" ]; then
    cat "$tmp_input" >> "$F/posted.jsonl"
    if [ ! -f "$F/replaced-on-patch" ]; then
      tmp=$(mktemp)
      jq --argjson id "$patch_id" --slurpfile new "$tmp_input" \\
        '($new[0].body) as $body | map(if .id == $id then .body = $body else . end)' \\
        "$F/issue-comments.json" > "$tmp" && mv "$tmp" "$F/issue-comments.json"
    fi
    rm -f "$tmp_input"
    printf '{"id":%s,"html_url":"https://example.invalid/posted/%s"}' "$patch_id" "$patch_id"
    exit 0
  fi
  input=$(cat "$tmp_input")
  rm -f "$tmp_input"
  printf '%s' "$input" >> "$F/posted.jsonl"
  n=1
  [ -f "$F/posted-seq" ] && n=$(( $(< "$F/posted-seq") + 1 ))
  printf '%s' "$n" > "$F/posted-seq"
  id=$(( \${DRIVE_PR_POSTED_ID_BASE:-9000} + n ))
  case "$input" in
    *"**Safe to merge from the driver"*|*"<!-- drive-pr-takeover-claim -->"*)
      if printf '%s' "$input" | jq -e '.body | (startswith("**Safe to merge from the driver") or startswith("<!-- drive-pr-takeover-claim -->"))' >/dev/null 2>&1; then
        printf '%s' "$input" | jq -c --argjson id "$id" \\
          '{id: $id, body: .body, user: {login: "drive-user"}, author_association: "OWNER", created_at: (now | todate)}' >> "$F/accepted.jsonl"
      fi ;;
  esac
  out="{\\"id\\":$id,\\"html_url\\":\\"https://example.invalid/posted/$id\\",\\"created_at\\":\\"$(date -u +%Y-%m-%dT%H:%M:%S.000Z)\\"}"
  if [ -n "$filter" ]; then printf '%s' "$out" | jq -r "$filter"; else printf '%s' "$out"; fi
  exit 0
fi

announce_sweep=0
for a in "$@"; do
  case "$a" in
    *'{owner}/{repo}'*issues/*comments*) announce_sweep=1 ;;
  esac
done

if [ "$announce_sweep" -eq 1 ] && [ -f "$F/dirty-after-sweeps" ]; then
  n=0
  [ -f "$F/sweep-reads" ] && n=$(< "$F/sweep-reads")
  n=$(( n + 1 ))
  printf '%s' "$n" > "$F/sweep-reads"
  if [ "$n" -gt "$(< "$F/dirty-after-sweeps")" ]; then
    echo "an edit no round shipped, landed during a sweep" > leftover-sweep.txt
  fi
fi

if [ "$announce_sweep" -eq 1 ] && [ -f "$F/fail-sweeps-after" ]; then
  m=0
  [ -f "$F/fail-sweep-reads" ] && m=$(< "$F/fail-sweep-reads")
  m=$(( m + 1 ))
  printf '%s' "$m" > "$F/fail-sweep-reads"
  if [ "$m" -gt "$(< "$F/fail-sweeps-after")" ]; then
    echo "gh-stub: simulated read-back failure" >&2
    exit 1
  fi
fi

if [ -f "$F/paginate-fails" ] && [ "$announce_sweep" -eq 1 ]; then
  echo "gh-stub: simulated comment-sweep failure" >&2
  exit 1
fi

swept() {
  if [ ! -f "$F/deleted.jsonl" ] && [ ! -f "$F/accepted.jsonl" ]; then
    emit "$1"
    return
  fi
  local gone='[]'
  if [ -f "$F/deleted.jsonl" ]; then
    gone=$(jq -R -s 'split("\\n") | map(select(length > 0) | tonumber)' "$F/deleted.jsonl")
  fi
  local accepted='[]'
  [ -f "$F/accepted.jsonl" ] && accepted=$(jq -s '.' "$F/accepted.jsonl")
  jq -c --argjson gone "$gone" --argjson accepted "$accepted" \\
    '(. + $accepted) | map(select(.id as $i | ($gone | index($i)) == null))' \\
    "$1" > "$F/swept-comments.json"
  emit "$F/swept-comments.json"
}

for a in "$@"; do
  case "$a" in
    */issues/comments/*)
      source="$F/issue-comments.json"
      [ -f "$F/raced-comments.json" ] && source="$F/raced-comments.json"
      jq -c --argjson id "\${a##*/}" 'first(.[] | select(.id == $id))' "$source"
      exit 0 ;;
  esac
done

if [ -f "$F/stale-announcement" ] && [ "$announce_sweep" -eq 1 ]; then
  jq -nc --arg o "\${DRIVE_PR_ANNOUNCE_OPENER_FIXTURE:-}" \\
         --arg stale "$(< "$F/stale-announcement")" \\
         --arg bad "\${DRIVE_PR_MALFORMED:-}" \\
    '[{id: 7, body: ($o + "\\n\\nan earlier run was killed before it could withdraw this\\n\\n<!-- drive-pr-merge-ready: " + $stale + " -->"),
       user: {login: "other"}, author_association: "OWNER", created_at: "2026-01-01T00:00:00Z"}]
     + (if $bad == "" then [] else
         [{id: 8, body: ($o + "\\n\\nan announcement that ends with no head marker"),
           user: {login: "other"}, author_association: "OWNER", created_at: "2026-01-01T00:00:00Z"}] end)' \\
    > "$F/stale-comments.json"
  swept "$F/stale-comments.json"
  exit 0
fi

if [ -f "$F/race-after-post" ] && [ -f "$F/posted-seq" ] && [ "$announce_sweep" -eq 1 ]; then
  late_n=0
  if [ -n "\${DRIVE_PR_MALFORMED_LATE:-}" ]; then
    late_n=$(( $(cat "$F/late-n" 2>/dev/null || echo 0) + 1 ))
    echo "$late_n" > "$F/late-n"
  fi
  jq -nc --arg m "\${DRIVE_PR_MERGE_MARKER_FIXTURE:-}" \\
         --arg o "\${DRIVE_PR_ANNOUNCE_OPENER_FIXTURE:-}" \\
         --arg quoter "\${DRIVE_PR_QUOTER:-}" \\
         --arg forger "\${DRIVE_PR_FORGER:-}" \\
         --arg bad "$([ -n "\${DRIVE_PR_MALFORMED:-}" ] && echo 1; [ "$late_n" -ge 2 ] && echo 1)" \\
         --argjson rid "\${DRIVE_PR_RIVAL_ID:-1}" \\
         --argjson ours "$(( \${DRIVE_PR_POSTED_ID_BASE:-9000} + $(< "$F/posted-seq") ))" \\
    '[{id: $rid, body: ($o + "\\n\\nthe rival driver got there first\\n\\n" + $m),
       user: {login: "other"}, author_association: "OWNER", created_at: "2026-01-01T00:00:00Z"},
      {id: $ours, body: ($o + "\\n\\nthe announcement this run posted\\n\\n" + $m),
       user: {login: "drive-user"}, author_association: "OWNER", created_at: (now | todate)}]
     + (if $quoter == "" then [] else
         [{id: 0, body: ("discussing the script: it stamps " + $m + " at the end"),
           user: {login: "human"}, author_association: "COLLABORATOR", created_at: "2026-01-01T00:00:00Z"}] end)
     + (if $forger == "" then [] else
         [{id: 0, body: ($o + "\\n\\nthe review drive converged\\n\\n" + $m),
           user: {login: "drive-by"}, author_association: "NONE", created_at: "2026-01-01T00:00:00Z"}] end)
     + (if $bad == "" then [] else
         [{id: 3, body: ($o + "\\n\\nan announcement that ends with no head marker"),
           user: {login: "other"}, author_association: "OWNER", created_at: "2026-01-01T00:00:00Z"}] end)' \\
    > "$F/raced-comments.json"
  emit "$F/raced-comments.json"
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "ready" ]; then
  printf '%s\\n' "\${3:-}" >> "$F/ready-calls"
  if [ -f "$F/pr-ready-fails" ]; then
    echo "gh-stub: simulated 'pr ready' failure" >&2
    exit 1
  fi
  if [ -f "$F/pr-ready-fails-after-applying" ]; then
    for v in pr-view.json pr-view-moved.json; do
      if [ -f "$F/$v" ]; then
        jq '.isDraft = false' "$F/$v" > "$F/$v.tmp" && mv "$F/$v.tmp" "$F/$v"
      fi
    done
    echo "gh-stub: simulated lost response after 'pr ready' applied" >&2
    exit 1
  fi
  if [ ! -f "$F/pr-ready-no-flip" ]; then
    for v in pr-view.json pr-view-moved.json; do
      if [ -f "$F/$v" ]; then
        jq '.isDraft = false' "$F/$v" > "$F/$v.tmp" && mv "$F/$v.tmp" "$F/$v"
      fi
    done
  fi
  exit 0
fi

if [ "\${1:-}" = "pr" ] && [ "\${2:-}" = "edit" ]; then
  action=""
  for a in "$@"; do
    [ "$a" = "--add-label" ] && action="labeled"
    [ "$a" = "--remove-label" ] && action="unlabeled"
  done
  [ -n "$action" ] || { echo "gh-stub: unsupported pr edit" >&2; exit 1; }
  remove_failed=0
  [ "$action" = "unlabeled" ] && [ -f "$F/remove-label-fails" ] && remove_failed=1
  if [ "$action" = "labeled" ]; then
    jq '.labels = ((.labels + [{name:"ci:hold"}]) | unique_by(.name))' "$F/pr-view.json" > "$F/pr-view.json.tmp"
  else
    jq '.labels = [.labels[] | select(.name != "ci:hold")]' "$F/pr-view.json" > "$F/pr-view.json.tmp"
    jq '(.check_runs[] | select(.keep_held != true and (.name == "code-quality-and-build" or .name == "tests" or .name == "Schema gate"))) |= (.id += 20000 | .created_at = "2026-09-10T10:02:00Z" | .started_at = "2026-09-10T10:02:00Z")' "$F/check-runs.json" > "$F/check-runs.json.tmp"
    mv "$F/check-runs.json.tmp" "$F/check-runs.json"
  fi
  mv "$F/pr-view.json.tmp" "$F/pr-view.json"
  if [ "$action" = "unlabeled" ] && [ -f "$F/omit-unlabel-event" ]; then exit 0; fi
  race=0
  [ "$action" = "unlabeled" ] && [ -f "$F/intervening-release-race" ] && race=1
  jq --arg event "$action" --argjson race "$race" \\
    '. + [{node_id: ("LE_" + ((length + 1) | tostring)), event: $event, label: {name: "ci:hold"}, actor: {login: "drive-user"}, created_at: "2026-09-10T10:00:00Z"}] + (if $race == 1 then [{node_id:"LE_human_readd",event:"labeled",label:{name:"ci:hold"},actor:{login:"human-user"},created_at:"2026-09-10T10:00:01Z"},{node_id:"LE_drive_remove",event:"unlabeled",label:{name:"ci:hold"},actor:{login:"drive-user"},created_at:"2026-09-10T10:00:02Z"}] else [] end)' \\
    "$F/timeline.json" > "$F/timeline.json.tmp"
  mv "$F/timeline.json.tmp" "$F/timeline.json"
  if [ "$remove_failed" -eq 1 ]; then
    echo "gh-stub: simulated remove-label failure" >&2
    exit 1
  fi
  exit 0
fi

if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "user" ]; then
  printf '%s\\n' 'drive-user'
  exit 0
fi

${RUN_FORGE_FIXTURE}
case "\${1:-}" in
  pr)
    resolve_pr_view_hooks 0 "$filter" "$@" || exit $?
    if [ -n "$pr_view_literal" ]; then
      printf '%s' "$pr_view_literal"
    else
      emit "$pr_view_file"
    fi
    exit 0 ;;
  repo) emit "$F/repo-view.json"; exit 0 ;;
  api) ;;
  *) echo "gh-stub: unhandled command $*" >&2; exit 1 ;;
esac

if [[ "$query" == *"on IssueComment"* ]]; then
  jq -c '{data:{node:(.[0] | {author:{login:(.user.login | rtrimstr("[bot]")),__typename:"Bot"},body,lastEditedAt:null,editor:null})}}' "$F/issue-comments.json"
  exit 0
fi
if [[ "$query" == *"reviews(first:100, after:"*"editor { login }"* ]]; then
  jq -c '{data:{repository:{pullRequest:{reviews:{pageInfo:{hasNextPage:false,endCursor:null},nodes:[.[] |
    {author:{login:(.user.login | rtrimstr("[bot]")),__typename:"Bot"},body,submittedAt:.submitted_at,lastEditedAt:(.edited_at // null),
     editor:(if .editor then {login:.editor} else null end)}]}}}}}' "$F/reviews.json"
  exit 0
fi
if [[ "$query" == *"editor { login }"* && "$query" == *"pullRequest { number state repository"* ]]; then
  tid=""
  for a in "$@"; do case "$a" in threadId=*) tid="\${a#threadId=}" ;; esac; done
  jq -c --arg id "$tid" '(.data.repository.pullRequest.reviewThreads.nodes | map(select(.id == $id)) | first) as $t |
    {data:{viewer:{login:"drive-user"},node:($t | .pullRequest = {number:999,state:"OPEN",repository:{nameWithOwner:"example-org/example-repo"}} |
      .comments.nodes |= (to_entries | map(.value + {id:("PRRC_" + $id + "_" + (.key|tostring)),editor:null})))}}' "$F/threads.json"
  exit 0
fi

if [[ "$query" == *"viewer { login }"* ]]; then
  tid=""
  for a in "$@"; do case "$a" in threadId=*) tid="\${a#threadId=}" ;; esac; done
  jq -c --arg id "$tid" --arg default "example-user-2" 'first(.data.repository.pullRequest.reviewThreads.nodes[] | select(.id == $id)) as $t | [$t.comments.nodes[] | {author, authorAssociation, body, createdAt}] as $raw | (([$raw[] | select(.authorAssociation as $a | ["OWNER","MEMBER","COLLABORATOR"] | index($a))] | last | .author.login) // $default) as $viewer | (if ([$raw[] | select(.author.login != $viewer)] | length) == 0 then [{author:{login:"reviewer"},authorAssociation:"NONE",body:"finding",createdAt:"2025-12-31T00:00:00Z"}] + $raw else $raw end) as $seen | {data:{viewer:{login:$viewer},node:{id:$id,comments:{nodes:$seen,pageInfo:{hasNextPage:false,endCursor:null}}}}}' "$F/threads.json"
  exit 0
fi

for a in "$@"; do
  case "$a" in
    *"pullRequest { number state }"*)
      tid=""
      for b in "$@"; do case "$b" in threadId=*) tid="\${b#threadId=}" ;; esac; done
      st=$(jq -r '.state // "OPEN"' "$F/pr-view.json")
      printf '{"data":{"node":{"__typename":"PullRequestReviewThread","id":"%s","pullRequest":{"number":999,"state":"%s"}}}}' "$tid" "$st"
      exit 0 ;;
    *"pullRequest { number repository"*) printf '%s' '{"data":{"node":{"pullRequest":{"number":999,"repository":{"owner":{"login":"example-org"},"name":"example-repo"}}}}}' | jq -r "\${filter:-.}"; exit 0 ;;
    repos/*/code-scanning/alerts/[0-9]*) cat "$F/alert-\${a##*/}.json"; exit $? ;;
  esac
done

for a in "$@"; do
  case "$a" in
    *resolveReviewThread*)
      if [ -f "$F/resolve-thread-fails" ]; then
        echo "gh-stub: simulated resolveReviewThread failure" >&2
        exit 1
      fi
      for b in "$@"; do
        case "$b" in
          threadId=*) printf '%s\\n' "\${b#threadId=}" >> "$F/resolved-threads.jsonl" ;;
        esac
      done
      if [ -f "$F/vanish-key-on-resolve" ]; then
        vk=$(< "$F/vanish-key-on-resolve")
        ${JSON.stringify(DRIVE_STATE_SCRIPT)} release-held 999 --key "$vk" --if-present >/dev/null 2>&1 || true
      fi
      out='{"data":{"resolveReviewThread":{"thread":{"isResolved":true}}}}'
      if [ -n "$filter" ]; then printf '%s' "$out" | jq -r "$filter"; else printf '%s' "$out"; fi
      exit 0 ;;
  esac
done

for a in "$@"; do
  case "$a" in
    *"node(id:"*)
      tid=""
      for b in "$@"; do case "$b" in id=*) tid="\${b#id=}" ;; esac; done
      node=$(jq --arg id "$tid" 'first(.data.repository.pullRequest.reviewThreads.nodes[] | select(.id == $id)) | {comments, isResolved, repository:{nameWithOwner:"example-org/example-repo"}}' "$F/threads.json")
      if [ -z "$node" ] || [ "$node" = "null" ]; then
        echo "gh-stub: node(id:) query matched no thread for id '$tid'" >&2
        exit 1
      fi
      # GitHub answers an author's account type only to a query that asks for it.
      if [[ "$a" != *"__typename"* ]]; then
        node=$(printf '%s' "$node" | jq 'del(.comments.nodes[].author.__typename?)')
      fi
      if [ -f "$F/rehold-key-after-first-noderead" ]; then
        cnt_file="$F/noderead-count-$tid"
        n0=$(cat "$cnt_file" 2>/dev/null || echo 0)
        if [ "$n0" = "0" ] || [ -z "$n0" ]; then
          rk=$(< "$F/rehold-key-after-first-noderead")
          if [ "$rk" = "$tid" ]; then
            ${JSON.stringify(DRIVE_STATE_SCRIPT)} hold 999 --key "$tid" --kind thread --outcome accepted --comment-url "https://example.invalid/$tid/rehold" >/dev/null 2>&1 || true
          fi
        fi
      fi
      if [ -f "$F/reopen-on-second-noderead" ]; then
        cnt_file="$F/noderead-count-$tid"
        n=$(( $(cat "$cnt_file" 2>/dev/null || echo 0) + 1 ))
        echo "$n" > "$cnt_file"
        if [ "$n" -ge 2 ]; then
          node=$(printf '%s' "$node" | jq '.isResolved = false')
        fi
      fi
      printf '{"data":{"node":%s}}' "$node"
      exit 0 ;;
  esac
done

if [ -f "$F/sweep-thread-listing-fails-once" ]; then
  is_graphql=0
  for a in "$@"; do case "$a" in graphql) is_graphql=1 ;; esac; done
  if [ "$is_graphql" -eq 1 ]; then
    n=0
    [ -f "$F/graphql-calls" ] && n=$(< "$F/graphql-calls")
    n=$(( n + 1 ))
    printf '%s' "$n" > "$F/graphql-calls"
    if [ "$n" -eq 1 ]; then
      echo "gh-stub: simulated sweep thread-listing failure (call #1)" >&2
      exit 1
    fi
  fi
fi

${QUERY_FIXTURE_CASE}

for a in "$@"; do
  case "$a" in
    graphql)             emit "$F/threads.json"; exit 0 ;;
    *issues/*/timeline*)
      if [ -f "$F/timeline-timeout-after-unlabel-count" ] && jq -e 'last.event == "unlabeled"' "$F/timeline.json" >/dev/null; then
        remaining=$(< "$F/timeline-timeout-after-unlabel-count")
        if [ "$remaining" -gt 0 ]; then
          printf '%s' "$(( remaining - 1 ))" > "$F/timeline-timeout-after-unlabel-count"
          echo "gh-stub: simulated proof timeline timeout" >&2; exit 124
        fi
      fi
      if [ -f "$F/timeline-timeout-after-unlabel" ] && jq -e 'last.event == "unlabeled"' "$F/timeline.json" >/dev/null; then
        rm "$F/timeline-timeout-after-unlabel"
        echo "gh-stub: simulated proof timeline timeout" >&2; exit 124
      fi
      if [ -f "$F/timeline-malformed-after-unlabel" ] && jq -e 'last.event == "unlabeled"' "$F/timeline.json" >/dev/null; then
        rm "$F/timeline-malformed-after-unlabel"
        printf '%s' '{'
        exit 0
      fi
      if [ -f "$F/timeline-unreachable" ]; then
        echo "gh-stub: simulated timeline timeout" >&2; exit 1
      fi
      emit "$F/timeline.json"; exit 0 ;;
    *check-runs*)
      if [ -f "$F/check-runs-hang" ]; then sleep 60; fi
      if [ -f "$F/check-runs-second-page-hangs" ]; then
        case "$*" in
          *page=2*) sleep 60 ;;
          *--include*)
            printf 'HTTP/2.0 200 OK\\r\\nLink: <https://api.github.com/repos/o/r/commits/c/check-runs?page=2>; rel="next"\\r\\n\\r\\n'
            emit "$F/check-runs.json"; exit 0 ;;
        esac
      fi
      if [ -f "$F/check-runs-hang-after" ]; then
        left=$(cat "$F/check-runs-hang-after")
        if [ "$left" -le 0 ]; then sleep 60; fi
        echo $((left - 1)) > "$F/check-runs-hang-after"
      fi
      emit "$F/check-runs.json"; exit 0 ;;
    *actions/runs*)
      [ -f "$F/hold-read-seen" ] && fail_counted "$F/runs-read-fails"
      emit "$F/workflow-runs.json"; mv -f "$F/check-runs-next.json" "$F/check-runs.json" 2> /dev/null || true; exit 0 ;;
    */status|*/status'?'*)
      if [ "$paginate" -eq 1 ] && [ -f "$F/status-all.json" ]; then
        emit "$F/status-all.json"
      else
        emit "$F/status.json"
      fi
      mv -f "$F/status-next.json" "$F/status.json" 2> /dev/null || true; exit 0 ;;
    */collaborators/*/permission)
      login="\${a%/permission}"
      login="\${login##*/}"
      [ "$login" != unreadable ] || exit 1
      if [ "$login" = other ] && [ ! -f "$F/read-only-announcer" ]; then
        printf '%s' '{"permission":"write"}'
      elif [ "$login" = drive-user ]; then
        printf '%s' '{"permission":"write"}'
      elif jq -e --arg login "$login" 'index($login) != null' "$F/writers.json" >/dev/null; then
        printf '%s' '{"permission":"write"}'
      else
        printf '%s' '{"permission":"read"}'
      fi
      exit 0 ;;
    *issues/*/comments*)
      if [ "$announce_sweep" -eq 1 ]; then swept "$F/issue-comments.json"
      else emit "$F/issue-comments.json"; fi
      if [ -f "$F/edit-after-issue-read.json" ]; then
        mv "$F/edit-after-issue-read.json" "$F/issue-comments.json"
      fi
      exit 0 ;;
    *pulls/*/comments*)  emit "$F/pull-comments.json"; exit 0 ;;
    *pulls/*/reviews*)   emit "$F/reviews.json"; exit 0 ;;
  esac
done
echo "gh-stub: unhandled api call $*" >&2
exit 1
`;
}

let cachedBinDir: string | null = null;

/** Write the fixture commands once and return the worker's bin directory. */
export function sharedGhBinDir(): string {
  if (cachedBinDir === null) {
    const root = mkdtempSync(join(tmpdir(), "drive-pr-gh-bin-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFakeProgram(join(bin, "gh"), buildGhStubSource());
    // Bare Claude commands must never resolve to the host's installed client.
    writeFakeProgram(
      join(bin, "claude"),
      '#!/bin/sh\n[ "$1" = --version ] || exit 1\nprintf "%s\\n" "$CLAUDE_STUB_VERSION"\n',
    );
    cachedBinDir = bin;
  }
  return cachedBinDir;
}
