# PR-target safety lint

A reviewer can have access to secrets or write permissions. A checkout of
untrusted code followed by a build can give that code the same access.
Keep the checkout on the base and inspect the proposed diff as data.

## Mechanism

The lint reports a workflow when it finds all of the following anywhere in
the file, even in separate jobs. It does not evaluate `if` or `needs`.

1. The parsed `on` names `pull_request_target`, `issue_comment` or
   `workflow_run`, or the text mentions `pull_request_target` anywhere.
   A reusable workflow runs on its caller's event, which its own `on`
   does not name.
2. A `with` input named `ref` or `repository` selects a pull ref such as
   `refs/pull/42/head` or uses an untrusted expression. These include the
   triggering run's `head_sha`, `head_branch` and `head_repository`,
   step outputs and environment variables.
3. A `run` step or a local action (`uses: ./…`) appears.

A base-only checkout passes. The lint accepts `github.sha`, `github.ref`,
`github.ref_name`, `github.repository`, `github.repository_owner` and
`github.event.repository.{full_name,default_branch}`. A workflow declaring
`pull_request_target` can also use `github.base_ref` and
`github.event.pull_request.base.{sha,ref,repo.full_name}`.

A workflow shared with ordinary `pull_request` can use the bare
`${{ github.event.pull_request.head.sha }}` as the `actions/checkout` ref
when it omits `repository` and has no `pull_request_target` trigger.
Neither a comment nor a follow-up run supplies that PR object. A pull ref
or an expression with a fallback still counts as untrusted.

The [YAML reader](../../../../lib/workflows.ts) rejects syntax errors and
duplicate keys. Exit 2 means the lint could not check an input, exit 1
reports a matching workflow and exit 0 means no match. A missing default
workflow directory counts as zero workflows.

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

The lint can flag unrelated jobs. It does not determine actual permissions,
trace shell fetches, inspect third-party actions or evaluate reusable
workflows. It accepts literals other than pull refs and does not determine
which branch an alternate repository will supply by default.

Review those paths separately. Protect the invocation and runtime too.
Running the checker from the proposed tree lets the change alter its own
check.

The native gate uses the shared implementation in Jig’s
[`lib/module-gates.ts`](../../../../lib/module-gates.ts). Keep the module and
`lib/` together in the pinned Jig checkout when adopting it.
