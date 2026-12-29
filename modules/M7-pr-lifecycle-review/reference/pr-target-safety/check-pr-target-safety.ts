// Flag an untrusted ref or repository paired with a run step or local action
// anywhere in a pull_request_target, issue_comment or workflow_run workflow.
// This lint does not determine which credentials a job receives. See README.
//
// Conventions (see ../../../M1-gates-enforcement-ladder/reference/grep-gate):
// exit 0 on pass, 1 on an unsafe workflow (per-file report), 2 on an input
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
