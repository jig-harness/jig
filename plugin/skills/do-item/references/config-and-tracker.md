# do-item: configuration, tracker operations, and error handling

## Contents

- [Consumer configuration](#consumer-configuration)
- [Process-signal labels](#process-signal-labels)
- [Tracker operations](#tracker-operations)
- [Tracker failure classes](#tracker-failure-classes)
- [Error handling](#error-handling)

The full configuration reference, process-signal label roles, tracker command
forms, exit classes, and error recovery table for [`SKILL.md`](../SKILL.md).
Run every command from the root of the repository the issue belongs to.
`<skill-dir>` stands for the directory holding `do-item`'s `SKILL.md`
(`${CLAUDE_SKILL_DIR}` in `SKILL.md`); a reference page is never substituted,
so replace it with that absolute path yourself.

## Consumer configuration

Every field is optional except `issue_tracker.team` on the Linear and Jira adapters (`issue_tracker.adapter: linear` or `jira`) and `issue_tracker.jira.site` on Jira.
The skill reads them at run time from `.config/jig.yaml`:

| Field | What it sets | When absent |
|-------|--------------|-------------|
| `issue_tracker.adapter` | Which tracker adapter the scripts use: `github` for GitHub Issues (the logged-in `gh` command-line client; its settings are under `issue_tracker.github`, [configuration reference](../../../CONFIGURATION.md#issue_tracker)) `linear` (credentials from `LINEAR_API_KEY` or `LINEAR_API_TOKEN`, else a logged-in `linear` command-line client), or `jira` for Jira Cloud (credentials from `JIRA_BEARER_TOKEN`, else `JIRA_TOKEN_COMMAND`, else `JIRA_EMAIL` and `JIRA_API_TOKEN`; its settings are under `issue_tracker.jira`, `site` required, `api_base` for Atlassian's API gateway). | `github` |
| `issue_tracker.team` | Linear and Jira: the team (Linear) or project (Jira) the repository files into, as the prefix its issue keys carry (`ENG` for `ENG-123`) | Required on Linear and Jira: the tracker scripts stop with a message naming this field. Not used on GitHub Issues. A file that sets it without naming `issue_tracker.adapter` is refused, since the default adapter has no team: add `adapter: linear` or `adapter: jira` |
| `issue_tracker.states` | Map from canonical state keys to the tracker's own state names | Each key title-cased, e.g. `in_progress` → "In Progress"; `pr_open` and `blocked` stay unset, and nothing moves an item there |
| `issue_tracker.file_command` | How to file a new issue (e.g. a slash command) | Ask the user to file it |
| `issue_tracker.labels` | The repository's label for each role the skill acts on (see [Process-signal labels](#process-signal-labels)) | The default names below |
| `issue_tracker.types` | The repository's work types and the types and labels that mark each (see [Step 1](../SKILL.md#step-1-fetch-the-issue)) | `bug`, `feature`, `improvement`, `task`, `spike`; `bug` marked by `issue_tracker.labels.bug`, the others by `<type>` and `type:<type>` |
| `do_item.work_types` | Fields of the depth table a type overrides | The table's defaults ([configuration reference](../../../CONFIGURATION.md#the-depth-table)) |
| `do_item.agents` | Routing from issue to implementing agent (see [Step 4a](../SKILL.md#step-4a-standard-start-no-sub-issues)) | Every issue goes to `general-purpose` |
| `routing` | The model tier and effort the implementer runs on, as rules (see [Step 4a](../SKILL.md#step-4a-standard-start-no-sub-issues)) | Routes are derived and printed, none applied |
| `do_item.scouts` | Pre-flight [scouts](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) per agent, `{agent: [scouts]}` | No scouts |
| `do_item.gates` | Mandatory review gates, `[{labels, paths, skill}]` | No gates |
| `do_item.preflight_command` | The repository's own start rules, run by every claim; [the commands chapter](../../../protocol/repo-commands.md) gives its input, exits, deadline and command-store rules | No check beyond the claim's own |
| `do_item.claim_from` | The canonical states a claim may start from, read from the default branch; any other state, or a status that maps to no canonical state, is refused | None: the claim's own restrictions apply (never an `in_progress`, `pr_open` or `blocked` item) |
| `do_item.claim_marker` | A claim posts a marker comment naming the session, host and branch before it writes, and the earliest marker on the item wins, so two hosts rarely both claim it (best effort: a lagging listing can let both win); read from the default branch | No marker; claims serialize on one host only |
| `do_item.override_label` | The label a claim a person started ahead of open blockers (`--override-blockers`) adds to the item, never removed by Jig; read from the default branch | No label. The claim's JSON reports the override and whether Jig posted the comment |
| `do_item.post_merge_state`, `do_item.post_merge_closer` | Where the [post-merge status rule](review-and-arm.md#post-merge-status-rule) stops (`done`, `ops_pending` or `in_review`), and who closes an item it leaves short of `done`, for the closing comment | `done`; a sentence saying a person closes the item |
| `do_item.guidance` | Implementation guidance, `[{labels, paths, skills, notes}]`, matched as gates are (see [claim-and-delegation.md](claim-and-delegation.md)) | No guidance |
| `do_item.execution_plan_block` | Name of the fenced block holding an epic's machine-readable execution plan | `execution-plan-v1` |
| `specs.adapters`, `specs.body_section`, `specs.verification_section` | Which spec adapters the resolver runs, in order, and the headings of the body's spec and verification sections ([Step 1](../SKILL.md#step-1-fetch-the-issue)) | Every adapter whose layout the repository holds, then `body`; the headings `Spec` and `Verification` |
| `drive.change_areas_catalog` | Path to the repository's [change-area catalog](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (areas, their agents, validation plan and mandatory review skills) | No catalog: validate with the repository's gate command |
| `repository.base_branch` | The integration branch pull requests land on | The repository's default branch |
| `drive.reviews_drafts` | `false` makes new pull requests open Ready, since the reviewer would not review a draft | Pull requests open as drafts |
| `pull_requests.*` | How pull requests are opened and stacked: `stacking`, `max_stack_depth`, `open_as`, `mark_ready`, `branch_name`, `issue_link`, `size_budget`, `size_ranges`, `labels`, `title_format`, `title_pattern`, `instructions` (see [pr-policy.md](pr-policy.md)) | One pull request per change against the integration branch, branch `{key_lower}-{slug}` (the key as a branch carries it, lowercased: `eng-123`, or `123` for `#123`; then the title as at most 40 lowercase characters), draft, `Closes <KEY>`, marked Ready after the first review round; a human merges |

Every field, its type and its default are in the plugin's
[configuration reference](../../../CONFIGURATION.md).

Canonical state keys are `backlog`, `todo`, `in_progress`, `in_review`,
`done`, `canceled`, and optionally `triage`, `pr_open`, `blocked`,
`ops_pending` and `duplicate`. `pr_open` is active work whose pull request
is open; `in_review` is merged and parked. `blocked` is started work whose
drive stopped with only parked work left: the drive-ledger projection moves
an item there and back ([configuration reference](../../../CONFIGURATION.md#issue_tracker)),
never this skill, and a claim refuses an item in it. `pr_open` and
`blocked` have no default name: unset, nothing moves an item there, and a
transition to either prints `skipped` and writes nothing.
This skill names states by key; read "`in_progress`" as "the tracker's
name for it from `issue_tracker.states`".

## Process-signal labels

The skill acts on a few labels as process signals, by role:

| Role (`issue_tracker.labels.<role>`) | Default | What it signals |
|---------------------------------------|---------|-----------------|
| `epic` | `epic` | An issue whose sub-issues are each delivered as their own pull request, one per `do-item` session; on Jira and GitHub, an issue whose own issue type `issue_tracker.labels.epic_types` lists is one too, without the label |
| `hitl` | `hitl` | A deliverable that is a human's judgment (human-in-the-loop, [HITL](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)); its facets are `<hitl>:<stakeholder>` (`hitl:legal`, `hitl:product`, …) |
| `manual_ops` | `manual-ops` | A step a person performs outside the code |
| `followup` | `pr-followup` | An issue filed from a review finding |
| `bug` | `bug`, `type:bug` | A bug |
| `pattern_prefix` | `pattern:` | A recurring pattern, `<prefix><slug>` |
| `batch_sizes` | `xs`, `small`, `medium` | Sizes the batch check (`/jig:work-batch`) may group |
| `extractable_tails` | `<hitl>`, `<hitl>:legal`, `<hitl>:tactical`, `<manual_ops>`, `<followup>` | Labels that identify open sub-issues an epic may hand off at closure. The configured `ops_pending` state also identifies a person check |

This skill writes each label by its default name; read it as the
repository's label for that role. A list-valued role (`bug`, `batch_sizes`,
`extractable_tails`) is a membership test against the repository's whole
list, never against the default names, which a repository may replace
entirely. `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker labels`
prints the repository's labels, defaults filled in. A repository that does not
use a label never triggers its rule.

## Tracker operations

The scripts reach the tracker through the tracker port in
`<skill-dir>/../../shared/tracker/`, whose adapter the overlay's
`issue_tracker.adapter` selects (`linear`, `github` or `jira`). Use the script
forms: they work on every adapter and map the workflow states for you. A
harness with a native integration for the same tracker may use it instead;
the native forms are given per adapter: Linear's Model Context Protocol
([MCP](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md)) tools, and
the `gh` command line for GitHub Issues. Jira has no native form here: use
the script forms. Where a later step names only a Linear tool, the GitHub
form is the row of this table it belongs to, and on Jira its script form.

| Operation | Script form | Native: Linear (MCP) | Native: GitHub Issues (`gh`) |
|-----------|-------------|----------------------|------------------------------|
| Get issue (labels, state, parent, children, sub-issue analysis) | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item get_issue "<KEY>"` | `mcp__linear__get_issue` (no children field) | `gh issue view` with its JSON fields `number`, `title`, `body`, `labels`, `state`, `stateReason`, `url` and, where the `gh` client offers it, `issueType` (no sub-issues field; `issueType.name` is the `nativeType`, `null` when the issue has none or the client lacks the field) |
| List comments | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item list_comments "<KEY>"` | `mcp__linear__list_comments` | `gh issue view` with the JSON field `comments` |
| List children | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker children "<KEY>"` | `mcp__linear__list_issues` with a parent filter | `gh api` on the issue's `sub_issues` endpoint |
| List issue relations | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker relations "<KEY>"` | `mcp__linear__get_issue` with relations included | The script form |
| Transition state | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker transition "<KEY>" <canonical-state>`, with `--post-merge` for the post-merge rule's moves | `mcp__linear__save_issue` with `state: <mapped name>` | The script form: a state is a label or a board option plus open or closed, which only the script maps |
| Post comment | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker comment "<KEY>" --body-file body.md` | `mcp__linear__save_comment` | `gh issue comment` with the body from a file |
| Attach a file, replacing older ones of its name or title | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker attach "<KEY>" --input attachment.json` (exit `3`: the tracker cannot hold the file, nothing written) | The script form | The script form: GitHub Issues has no file upload, and the script carries a text file in a marked comment or links a hosted copy |
| List or fetch attachments | `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker attachments "<KEY>"`; `… fetch-attachment "<KEY>" <id> --out <file>` | The script form | The script form |
| File a new issue | The consumer's `issue_tracker.file_command` | — | — |

The harness refuses a write (`authority-unverified`) unless it can prove the
target unmanaged. It can do that for GitHub Issues without a project board
only: nothing ties a Linear team, a Jira project or a board to a registry yet,
so there the script forms read and every write is refused. A native write is
never a way round that refusal: stop and report it.

An issue key is `ENG-123` on Linear and Jira, where `issue_tracker.team`
names the prefix, and `#123` on GitHub Issues, an issue of the configured repository;
a person may also give a GitHub issue as `123` or as its web address, which
the scripts read as `#123`. This skill writes a key as `<KEY>`. Quote it
on a command line (`"<KEY>"`): an unquoted `#` starts a shell comment. A file
or directory named after an issue uses the key's file name: the key itself
on Linear, `issue-123` for `#123`.

## Tracker failure classes

A `do-item tracker` operation that a failed call to the tracker stopped exits
with the call's [failure class](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md),
its reason on stderr after the class's name (`UNREACHABLE: …`); any other
failure exits `1`, and `2`, `3` and `4` keep the meanings each operation
gives them:

| Exit | Class | What to do |
|------|-------|------------|
| `5` | `rate-limited`; stderr `RATE-LIMITED until <time>` | Stop and report the time; a dispatched pass records `waits` ([dispatched-passes.md](dispatched-passes.md)) |
| `6` | `unreachable`: no answer; "the request may have been applied" when it left | Run it again later; after a write, read the item first |
| `7` | `too-costly`: the tracker ran out of time on the request | Run it again later, or ask for less |
| `8` | `server-fault`: the tracker answered with a fault of its own | Run it again later |
| `9` | `unauthorized`: the credential is missing, expired or refused | Fix the credential ([Error handling](#error-handling)) |
| `10` | `not-found`: the item does not exist or is not visible | Check the key |
| `11` | `invalid`: the tracker refused the request as malformed | Report it: the request is the defect |

The launcher has exits of its own, each with a `jig: …` line on standard error
and no output: `4` with `version-incompatible` (the harness is missing or is
not the tested one), `2` (its options are wrong) and `11` (a fault). No script
ran: report the line.

A read the tracker did not answer, or answered with a fault, was already
sent once more inside the call; a write never is.

## Error handling

| Error | Solution |
|-------|----------|
| Issue not found | Check the key against the tracker's form ([Tracker operations](#tracker-operations)); list the tracker's issues (Linear: `linear issue list --team <issue_tracker.team>`; GitHub Issues: `gh issue list` on the configured repository) |
| Tracker unreachable on one transport | Establish the alternate transport only before a write; after an ambiguous write, read the item first and retry only an operation the live state proves safe. Record the successful transport for later calls. |
| A tracker script exits `6` to `11` | The failure class names the cause ([Tracker failure classes](#tracker-failure-classes)); `6`, `7` and `8` clear by waiting |
| Missing tracker credential | Set the adapter's credential (Linear: `LINEAR_API_KEY` or `LINEAR_API_TOKEN`, or log in to the `linear` command-line client; GitHub Issues: sign in with `gh auth login`, and add the `project` scope with `gh auth refresh` when the states are on a board; Jira: `JIRA_BEARER_TOKEN`, `JIRA_TOKEN_COMMAND`, or `JIRA_EMAIL` and `JIRA_API_TOKEN`, an error naming `JIRA_TOKEN_COMMAND` meaning that command failed), or use the harness's native integration |
