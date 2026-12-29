// PR-target safety lint: fork-unsafe reviewer wiring must fail loudly.
//
// The problem it catches. An automated reviewer needs repository secrets (model
// keys, a bot token) to post its findings, so its workflow runs on a privileged
// trigger — `pull_request_target`, `issue_comment` or `workflow_run` — which
// executes in the BASE repo's privileged context (secrets + a write token)
// even for code a fork or another run controls. If such a workflow ALSO checks
// out the untrusted head / fork code (a pull ref, or the head of the triggering
// run) AND then runs code (a `run:` step, or an `npm install` firing lifecycle
// scripts), that code can exfiltrate those secrets. This is a well-known CI
// foot-gun, not a hypothetical.
//
// The safe pattern (see README): under a privileged trigger, treat the head's
// code as DATA — analyze the diff, don't execute the PR's own code in the
// privileged job. A reviewer that must run the PR's build belongs on the
// `pull_request` trigger (no secrets) with results handed back via artifacts.
//
// What this flags — a workflow where ALL THREE hold:
//   1. it is triggered by `pull_request_target`, `issue_comment` or
//      `workflow_run`, AND
//   2. it checks out a ref it cannot show to be the base (a `ref:`/`repository:`
//      value naming a `pull/` ref or holding any expression outside the base
//      side of the pull request or the repository; the list is in the README), AND
//   3. any job reachable on the privileged trigger has an execution path
//      (paired across all privileged-reachable jobs so cross-job artifact and
//      cache transfers are caught; only a job strictly pinned to a single
//      non-privileged `github.event_name` is excluded).
// High-recall by design: a false positive is a two-line review; a false
// negative is a leaked secret. A workflow that omits any of the three passes.
// Workflows are read through the shared reader in lib/workflows.ts (js-yaml);
// one that does not parse, or repeats a key, exits 2.
//
// Conventions (see ../../../M1-gates-enforcement-ladder/reference/grep-gate):
// exit 0 on pass, 1 on an unsafe workflow (per-file report), 2 on a usage
// error; inputs via args or WORKFLOWS_DIR so the self-test drives it with
// fixtures. A missing workflows dir passes (safe to wire early).
//
// Usage:
//   check-pr-target-safety.ts                       # scan .github/workflows
//   check-pr-target-safety.ts path/to/wf.yml ...    # explicit files
//   WORKFLOWS_DIR=path check-pr-target-safety.ts
import { runGate } from "../../../../lib/module-gates.ts";

if (import.meta.main)
  process.exitCode = await runGate("check-pr-target-safety");
