# do-item: pull-request policy

## Contents

- [Planning a branch and opening a pull request](#planning-a-branch-and-opening-a-pull-request)
- [Opening arguments and body rules](#opening-arguments-and-body-rules)
- [Exit codes and policy refusals](#exit-codes-and-policy-refusals)
- [Stacking](#stacking)

The full pull-request policy procedure for [`SKILL.md`](../SKILL.md) § Pull-request policy.
Run every command from the root of the repository the issue belongs to.
`<skill-dir>` stands for the directory holding `do-item`'s `SKILL.md`
(`${CLAUDE_SKILL_DIR}` in `SKILL.md`); a reference page is never substituted,
so replace it with that absolute path yourself.

## Planning a branch and opening a pull request

**exact** — Never improvise how a pull request is named, based, opened or
sized. `do-item pr-plan` applies the repository's policy (`pull_requests`
and the facts derived from the repository) and prints what to do:

The opening plan warns on foreign merges, listing the commits they bring in.
For bug-type work, it also warns when the branch's commits carry no
`Repair-Origin` statement, naming a change (`#<PR>` or `<commit>` with how
it was established), `none` and `unknown`, and accepts `unknown`; add the
trailer to the repair's commit message before pushing and repeat the warning
in the status message ([review-and-arm.md § Repair origin](review-and-arm.md#repair-origin)).
With a change-area catalog, it adds the directly touched areas' tracker labels
and flags to the fixed labels; implied areas add none. Unreadable history or
catalog data stops planning. With `--issue-json` (the `issue.json` Step 1
wrote), it adds the labels `pull_requests.labels_from_issue` maps the
issue's labels to and requests the reviewers `pull_requests.reviewers_from_issue`
maps them to (`--reviewer`), ignoring case, beside the touched areas' `pr`
labels and reviewers; it stops (exit `1`) naming a mapped label the
repository does not have.

```bash
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item pr-plan branch --issue "<KEY>" --title "<issue title>" --issue-json issue.json
bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item pr-plan open --issue "<KEY>" --issue-json issue.json [--stack-on <branch>] [--accept-oversize "<class>: <reason>"] [--accept-oversize-class <class>] [--json]
```

- `branch` prints the branch name for the issue, for a **new** pull request,
  on its first line, and on its second the base to cut it from with what
  chose it (`base: <branch> (<source>)`): the integration branch, or the
  release line a `pull_requests.base_rules` entry names for one of the
  issue's labels. Create the working branch with that name from
  `<remote>/<base>` (fetch the base first) before the implementing agent
  writes anything; a stacked change is cut from its predecessor's branch
  instead. When the harness has already created
  the working branch and its instructions forbid renaming it, keep that
  branch and say so in the status message; the issue-link line in the body
  still links the pull request. An item that already has an open pull
  request gets no branch and no second pull request: its work continues on
  that pull request, driven with `/jig:drive-pr <PR>`, which places the
  drive in a working tree on the pull request's head (Step 4).

## Opening arguments and body rules

- `open` prints the plan for the current branch, after validation and the
  pre-PR review gate pass: the `base` and the rule that chose it (it refuses,
  exit `3`, a rule's base the remote does not have), the `gh pr create` arguments the policy
  fixes (`createArgs`: base, `--draft` or not, labels, reviewers), commands to run after
  creating it (`afterCreate`, such as linking a native stack, with
  `<PR URL>` replaced by the URL `gh pr create` prints), the title convention (under a
  `title_pattern`, the title with the issue key filled in and `<summary>` for
  the part to write), the template(s) to fill
  in, the issue-link line, the size against its budget, how it will be
  merged, and warnings. Then open it with exactly those arguments:

  ```bash
  bun "<skill-dir>/../../shared/command.ts" -- gh pr create <createArgs...> --title "<title in the planned convention>" --body-file <body.md>
  ```

  Under `pull_requests.title_format: pattern` the plan's `title` is the
  title rendered from `pull_requests.title_pattern` (`ENG-12: <summary>`):
  use it, shortening only the summary part, never the key.

  Fill the body from the planned template when there is one — use the vetted
  base-commit template content (`body.templateContents`) or read it from the
  pinned `baseCommit` (never from the checkout's working tree) — follow any
  base-commit pull-request instructions (`pull_requests.instructions`) the
  plan prints, put the issue-link line in it, and repeat every warning in the
  status message.
  When the item's claim overrode its blockers, add a `## Blocker override`
  section with the person's reason and the advisory line
  `Merge after: <blocker keys>` when there are blocker keys. Use the claim
  JSON or the evidence recovered when
  [resuming a claim](claim-and-delegation.md#blocker-override).
  Display the reason and keys as literal text using the same inline code
  spans as the tracker comment. The merge order is advice to the reviewer
  and the person who merges. Then run each `afterCreate` command.

## Exit codes and policy refusals

Exit codes of `open`: `0` plan printed; `3` the policy refuses this pull
request, with the reason and the remedy on stderr; `1` the policy or a
repository fact could not be read; `2` usage. On `3`, follow the remedy, never
work around it:

- **Stacking refused** (`pull_requests.stacking: none`, a base that does not
  lead to the integration branch, or a stack deeper than `max_stack_depth`):
  open against the integration branch once the predecessor merges, or
  deliver the dependent change in the same pull request. Never base a pull
  request on another branch by hand.
- **Over `size_budget`**: split the change into pull requests that each fit
  (as a stack when `stacking` allows one, opening each upper layer with
  `--stack-on` the layer below). Only when it genuinely cannot be split,
  re-run with `--accept-oversize "<class>: <reason>"` (or
  `--accept-oversize-class <class>` beside `--accept-oversize <reason>`),
  the class one of `mechanical-rewrite`,
  `generated-output-outside-declared-paths` or `indivisible-change`, and
  state `- Reason class: <class>` and `- Reason: <reason>` under `## Size`
  in the body, so the class can be counted from the pull request. An
  acceptance without a class is refused, naming the list.
- **What the size counts**: authored changed lines. Paths the repository
  declares derived or generated, lockfiles, vendored paths and the audit
  record are left out and named beside the size; a pure rename counts only
  its changed lines. `pull_requests.size_ranges` warns before code is
  written when the issue's size implies a pull request over the budget.

## Stacking

`--stack-on <branch>` asks to base the pull request on the head branch of
another open pull request instead of the integration branch (a
[stacked pull request](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)). Use it only
when this change builds on that pull request's unmerged work and the policy
allows stacking. With `stacking: native` the plan's `afterCreate` links the
new pull request into a GitHub stack with the gh-stack extension; with
`branch` it is a plain chain, and the plan warns when merged branches are not
deleted (GitHub then does not retarget the layer above).
