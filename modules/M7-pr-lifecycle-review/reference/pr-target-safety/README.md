# PR-target safety lint

A security gate for the one wiring mistake that turns an automated PR reviewer
into a secret-leak: giving a fork's code both **repository secrets** and a way
to **run**.

## Why it exists

An automated reviewer needs secrets (a model key, a bot token) to do its job,
so its workflow runs on a privileged trigger — `pull_request_target`,
`issue_comment` or `workflow_run` — which, unlike plain `pull_request`,
executes in the **base** repository's privileged context (where repository
secrets and write permissions can be granted, depending on configured
`permissions` and repository settings) *even for pull requests opened from
forks or heads named by another run*. That is
exactly what you want for *posting* a review. It becomes dangerous the moment
the same job also **checks out the untrusted fork code and runs it** (a `run:`
step, or an `npm install` that fires package lifecycle scripts): the fork's own
code now executes with your secrets in scope and can steal them. This is a
well-documented [CI](../../../../GLOSSARY.md) foot-gun.

The safe shape is the harness's **containment guard** made concrete: under
a privileged trigger, treat the head's code as *data* — analyze the diff, never
execute the PR's own code in the privileged job. Work that must run the PR's
build belongs on the `pull_request` trigger (no secrets for forks), handing
results back via artifacts.

## Mechanism

The lint flags a workflow only when **all three** hold:

1. its parsed `on:` declares a privileged trigger — `pull_request_target`,
   `issue_comment` or `workflow_run`; and
2. it checks out a ref it cannot show to be the base: a `ref:` or
   `repository:` input (under a `with:`, in any letter case) naming a
   `pull/` ref, or holding any `${{ }}`
   expression other than the repository's base side (`github.sha`,
   `github.ref`, `github.ref_name`, `github.repository`,
   `github.repository_owner`, `github.event.repository.full_name` or
   `.default_branch`, plus `github.base_ref` and
   `github.event.pull_request.base.{sha,ref,repo.full_name}` when
   `pull_request_target` is the privileged trigger). Under `issue_comment`
   that makes `refs/pull/…` untrusted, and under `workflow_run` it makes the
   head of the triggering run (`head_sha`, `head_branch` or
   `head_repository`) untrusted; and
3. any job reachable under a privileged trigger has an execution path — a
   `run:` step, a local action (`uses: ./…`) loaded from the checkout, or a
   reusable-workflow call (`uses:`). Pairing spans all jobs that can run under
   the privileged trigger (whether or not connected by `needs:`, so cross-job
   artifact or cache transfers are caught); only a job whose `if:` strictly
   pins `github.event_name` to a single non-privileged event (such as
   `github.event_name == 'pull_request'`) is excluded.

Omit any one and it passes: a workflow on any of these triggers that checks out
only the base passes; plain `pull_request` workflows (which by default withhold
secrets and grant a read-only token for forks, depending on repository
settings) are not flagged; a privileged workflow with no `run:` step, no local
action and no untrusted reusable-workflow call has no detected execution path.
It is
deliberately **high-recall** — a false positive costs a two-line review; a
false negative costs a leaked secret. That is why point 2 lists what is safe
rather than what is not: the head reaches a checkout through many spellings
(an `env.` variable, a step output, bracket access, the merge ref), and every
one of them is outside the list.

The lint reads each workflow through Jig's shared workflow reader
([`lib/workflows.ts`](../../../../lib/workflows.ts), with a vendored js-yaml),
so a value is judged as GitHub sees it, whether it is written folded, quoted,
escaped, in a flow mapping or through an anchor; the trigger is read from the
parsed `on:` declaration. A file that does not parse, or repeats a
key, fails the lint with exit 2.

A literal `ref:` or `repository:` passes: under these triggers the workflow
file comes from the base or default branch, so a literal was written by the
base's maintainers, not by the pull request. The lint looks for values the
pull request or triggering run controls.

## Mirror it on both rungs

This is a [CI](../../../../GLOSSARY.md) concern by nature (the workflows are the
thing being checked), so run it as a required check on every PR that touches
`.github/workflows/`. A pre-commit run is a nice-to-have; CI is the authority
(see [M1](../../../M1-gates-enforcement-ladder/)).

```sh
WORKFLOWS_DIR=.github/workflows bun ./check-pr-target-safety.ts
```

## Files

| File | Role |
|------|------|
| `check-pr-target-safety.ts` | the gate; `WORKFLOWS_DIR` or file args select inputs |
| `check-pr-target-safety.test.ts` | paired self-test |
| `fixtures/safe/` | base-only checkout on each privileged trigger, explicit base sha, plain `pull_request`, data-only labeler — must pass |
| `fixtures/unsafe/` | each privileged trigger (`pull_request_target`, `issue_comment`, `workflow_run`) + untrusted checkout (head, pull ref, triggering run head, fork, merge ref, `env.` indirection) + a `run:` step or local action — must fail |

Run the self-test with `bun test ./check-pr-target-safety.test.ts` (and run the shared cases with
`bun test ../../../../lib/module-gates.test.ts` from this directory).

## Known limits

It parses the workflow but does not evaluate it. What it does not see:

- untrusted code a `run:` script fetches itself (`git fetch` of a pull
  request ref, `gh pr checkout`), or a third-party action that executes the
  checkout with no `run:` step and no local action;
- which privileged-reachable job a checkout and an execution path belong to:
  any untrusted checkout and any execution path across jobs that can run on
  the privileged trigger count together (so cross-job artifact and cache
  transfers cannot slip past).

The last one over-flags, which is the right direction for a security gate; the
first is a gap to close by review. The lint also runs from the tree it checks,
so a pull request that weakens it is checked by its weakened copy; a reviewer
of the change to the lint is the control there.

The native gate uses the shared implementation in Jig’s
[`lib/module-gates.ts`](../../../../lib/module-gates.ts). Keep the module and
`lib/` together in the pinned Jig checkout when adopting it.
