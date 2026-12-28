---
name: audit
description: "Audit a repository against Jig's practice modules: validate configuration, score maturity with evidence, compare against the committed audit, and recommend priorities in HTML. Writes its audit record; changes nothing else unless applying."
argument-hint: "[apply <ref> ...] | [portfolio <name>=<record> ...] | (paste an audit_feedback block)"
disable-model-invocation: true
allowed-tools: "Read Write Edit Grep Glob Agent Bash(bun *) Bash(git *) Bash(gh *)"
---

# Audit a repository

Tell a repository where it stands against Jig's practice modules
([modules](https://github.com/jig-harness/jig/blob/main/modules/README.md)), and,
on every later run, what changed since. The audit writes one file, the record
`.config/jig-audit.yaml`, and changes nothing else in the repository unless the
user asks to apply a recommendation (step 8).

### Paths and working directory

`${CLAUDE_SKILL_DIR}` in the commands below stands for the absolute path of the
directory containing this `SKILL.md`. Claude Code fills it in. In any other
harness, replace it with that path yourself before running a command: a shell
would expand the unset variable to an empty string. An installed plugin keeps
its skills under the tool's plugin cache, one folder per version (for Claude
Code, `~/.claude/plugins/cache/jig/jig/<version>/skills/audit`); take the
newest version's.

If `bun` fails with a message that the repository's `mise.toml` is not
trusted, `bun` is a mise shim reading the audited repository's
configuration: run `mise trust` there when the user agrees, or call the Bun
binary directly (`mise which bun` prints its path).

Run every command from the root of the repository under audit. Never `cd` into
the skill directory. Use a full clone, not a shallow one: several questions
need history. The method in detail is in
`${CLAUDE_SKILL_DIR}/references/methodology.md`; read it before the first step.

A `skill …` command runs in the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
exit `4` with a message from the launcher means that the harness is not
installed or not verified, and nothing ran: report it, with the remedy it names.

### The scratch folder

The draft record, the fit report and the report source are written to a
folder outside the repository's tracked files, made for this audit alone:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit scratch
```

In an agent workspace that keeps a gitignored `.context/` folder, add
`--directory .context/jig-audit`, so the files outlive the session, still one
per run. Use the printed path for `<scratch>` below. Never a fixed path, shared (`/tmp/jigaudit`) or per checkout
(`.context/jig-audit/` itself): two audits would overwrite each other's
files. The tools refuse a record whose commit the repository does not hold,
and a report for another repository, but not two audits of one repository.

### Before the first step

The record names one commit, so settle what the audit should describe first:

1. Check out the integration branch, up to date with its remote. Step 1
   warns when the checkout is behind it.
2. When step 1 reports a leftover `groundwork` configuration or other
   errors the user wants fixed, fix them and commit before step 3; the
   audit then scores the fixed configuration.
3. Install the repository's dependencies, so the hooks the audit finds
   configured can run. On macOS `/tmp` is a symlink to `/private/tmp` and
   some install scripts refuse a symlinked path, so make any worktree under
   its resolved filesystem path; the temporary worktree that `--at` makes
   already uses one. `score.ts` in `--draft` mode refuses a checkout whose
   tracked files differ from the commit; `--at HEAD` scores the commit from
   a temporary worktree instead, which stays for the whole audit (§ Score).

### Unattended runs

When nobody can answer during the run (a non-interactive session, or a
request such as "optimize this repository for Jig" made without staying for
the result), never block on a question: take each default this file names,
say which in the report's summary, and make the profile the sheet's first
decision. Applying recommendations without the team's decisions is allowed
only when the request asks for changes, and then only as step 8's
unattended tiers say.

## Arguments

- No argument: audit the repository (steps 1–6).
- A pasted `audit_feedback:` block (the audit sheet's **Copy decisions**):
  record the team's decisions and plan the accepted work (step 7).
- `apply <ref> …`: apply recommendations of the last audit (step 8).
- `portfolio <name>=<record> …`: compare several repositories' records
  (step 9).

## 1. Configuration fit

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit config-fit
```

It checks the repository's `.config/jig.yaml` against the plugin's
configuration schema (`${CLAUDE_SKILL_DIR}/config-schema.yaml`) and against the
repository: unknown, refused, retired and deprecated fields, wrong types, what the
skills' own validation rejects (a rule that names an unknown fact or gives a
value of the wrong kind, in any field the
[rule matchers' chapter](../../protocol/rule-matchers.md) lists, included), commands and paths that do not exist, required
checks that never run, a tracker that cannot be reached (on Jira, with each
`issue_tracker.jira.field_labels` entry resolved against the site), configured
facet stores that cannot be used (GitHub, Jira and Linear; on Jira, a facet's
field missing from the create screen of an issue type Jig files), Jira's
estimate of the open issues before and after `issue_tracker.jira.pool_issue_types`
limits the pool (one estimate request each; the transport may resend one after a transient failure; past 5 seconds the counts are a warning,
`unchecked:issue_tracker.pool_scope`, naming the bound), recent integration-branch commit subjects that do not follow
`pull_requests.title_pattern` (an inference about pull request titles that holds
for squash merges; merge or rebase merging leaves other subjects), a base `pull_requests.base_rules`
names that the repository lacks, declared values the repository contradicts, tracker
labels that the label taxonomy (`issue_tracker.taxonomy`, or `label-taxonomy.yaml`
when that is unset) does not define, a `review.taxonomy.types` that differs from
that taxonomy, a label `do_item.agents.labels` routes that it does not define, or an
`agent:` label of its left unrouted where others are routed (`taxonomy:<field>`), a
repository that keeps issue facets on its tracker and runs no weekly sweep for
issues filed without them (`suggestion:issue_tracker.sweep`), a comment-only
scheduled sweep without `--position <file>` to reach issues past the read cap
(`suggestion:issue_tracker.sweep.position`), workflow steps that open pull requests
(`peter-evans/create-pull-request`, `gh pr create`) without an `automation:` label
(`suggestion:automation-labels`), and settings its shape suggests. Each finding has
an id (`config/<id>`). Exit 1 means at least one error; it is a finding, not a
reason to stop. Without network access or `gh`, add `--offline`; the forge and
tracker questions are then reported as unchecked, never as passing.

It judges the repository's file alone: the user file (`~/.jig/jig.yaml`) and
`JIG__*` variables belong to whoever runs the audit. What they add on this
machine is reported as facts (`fact:user-layer`, `fact:environment-layer`),
a user file that sets a field only a repository may set is a warning
(`fact:user-layer-refused`), and so is one whose `drive.pass_args`,
`drive.codex_pass_args` or `drive.codex_bypass` a drive would stop on
(`fact:user-layer-invalid`). A
repository's file that sets a field only the host may is an error, whatever it
sets it to (`user-only:<field>`). The tracker check is the exception: it probes the
tracker the skills here select, so it reads all three layers, and layers that
cannot be loaded are an error, since every skill here refuses them too.

If it warns `fact:newer-plugin-installed`, stop and tell the user: this
session runs an older plugin than the one installed, and a session keeps the
version it started with. Audit again in a new session.

Keep its **Facts** section: the integration branch, its protection and the
required checks are evidence for steps 2 and 3, and the profile facts (people
committing in the last 90 days and the last year, automation counted apart;
CI files that name deploy, release or publish work or run on a release or a
pushed tag, and tracked files that configure a deploy (systemd units, a
top-level deploy or infrastructure directory, a Procfile, a hosting
platform's configuration); documents whose path or first heading names a
compliance regime; and the `suggested_profile` they support, with an
`alternative` beside it: the suggested profile when the record declares
another, regulated-strict when compliance documents sit beside
team-standard; also as `profile_facts` in the `--json` output) are what step 3 suggests a
profile from. Save its `--json` output to
the scratch folder as well (`bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdout-file <scratch>/fit.json --stdout-exit-code 1 -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit config-fit --json`): the
audit sheet shows it. `--stdout-exit-code 1` also saves the complete report
when configuration findings produce exit 1; the command still returns that
status. When the repository has no configuration file, or the
check suggests settings, the report includes a starter configuration
(the `--draft` mode of `config-fit.ts` prints it alone). Render the sheet from an online
fit report where the forge can be read: an `--offline` one makes the sheet
show branch protection and the other host settings as unchecked.

## 2. Surveys and stack

Write the draft record first (step 3) and slice it by survey so each
subagent reads only its own modules' criteria and never writes the draft
([survey workers](references/survey-workers.md)). Run the survey prompts in
`${CLAUDE_SKILL_DIR}/references/survey-prompts/` as read-only surveys, each
with `00-shared-preamble.md` prepended and given `<scratch>/fit.json` (the
host facts step 1 read, so no survey queries the host again) and its own
module-sliced draft. Each returns its synthesis and answers for its own
modules' open criteria, in the format `record.ts`’s `fill` operation reads.
Run them in parallel subagents where the harness has them; otherwise one
after another, with the same evidence rules. Under about 300 tracked files,
survey it yourself, prompt by prompt. A mature repository's parallel
surveys take a few hundred thousand tokens: say so before starting.

For M12's merge-conflict evidence where work runs in parallel, run the
sibling skill's read-only replay once from the target repository:

```bash
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdout-file <scratch>/merge-conflicts.json -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill resolve-conflicts history --days 30 --json
```

Give survey 3 this report with the draft. Keep the window, recurrence
threshold, reachable-ref scope, skipped merges and cause-accuracy statement in the synthesis. The replay never
fetches and writes its temporary objects outside the repository; do not
fetch pull-request heads just for the audit. If git is unsupported or the
report fails, record the command and error as unchecked evidence; never
turn a failed or empty report into a clean history. The audit's run shows
current conflicts, not that the repository already practices measurement:
score `M12/merge-conflict-hotspots-measured` from its retained reports and
hotspot remedies or keep decisions. The history report does not read live
events: if retained live-event evidence is supplied separately, state its
clone-local coverage; its silence never proves a clean branch. Do not write conflict events, reflection
findings or tracker issues during the read-only audit. For a historical
snapshot, current refs and this clone's live events describe a different
population: mark the replay inapplicable to that snapshot and score from
its recorded evidence instead.

Then run the drift pass yourself, once, as `references/methodology.md` says:
drift crosses modules, and surveys that each look for it report the same
contradiction several times. Detect the stack and the repository host's
enforcement as `references/methodology.md` step 2 says. Never print a
credential you find.

## 3. Score the criteria

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit score --draft <scratch>/jig-audit.next.yaml
```

Add `--profile <id>` (with `--conditions M12,…` and `--heading-to <id>` as
the profile's conditional targets and growth need) to leave the criteria
beyond that profile's target unexamined: they are scored `not-examined`, which
meets no bar, is never a gap, and shows on the sheet as not examined. On a
re-audit the prior record's profile is the default; `--examine-all` scores
everything. On a first audit, pass the profile the user chose or step 1's
`suggested_profile`. A `--profile` other than the prior record's adds its
targets to those of the profile the record declares, which the draft keeps;
it never narrows them.

When the user has chosen the profile, add `--declare`: the draft then
declares it (with `--conditions` and `--heading-to`) as the record's
`profile`, in place of the prior record's, so it need not be set by hand.
Otherwise leave the profile undeclared and make it the sheet's first
decision.

Add `--at <rev>` when the checkout has uncommitted changes. `score.ts` checks
the commit out into a temporary worktree and keeps it: the draft's first
line, `# snapshot: <dir>`, names it. Every survey reads the repository's
files there, not the checkout's, so pass that folder to the surveys. When the
record is done, remove it with
`bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --timeout-seconds 3600 -- git worktree remove --force <dir>`.

The draft holds one entry per criterion of every module, with the criterion
and its pass bar as comments and the prior audit's answer when there is one
(as a comment, for a criterion the draft leaves `not-examined`).
Criteria whose probe found the precondition missing are already scored
`absent`; a probe that could not read a file is marked unchecked and left for
you. A criterion commented `# probe capped: …; at most <rung>` lacks only what
a higher rung needs (usually CI): it is left for you; score what you observe,
no higher than that rung. Its entry carries `at_most: <rung>`, and `record.ts`’s `fill` operation, `merge` and `check` refuse a score above it. The format of criteria and probes is in
`${CLAUDE_SKILL_DIR}/criteria/README.md`.

Fill every `score: null` with `absent`, `convention`, `advisory`,
`mechanical` or `expected-absent`, and every `evidence` with file paths (and
the host query, for settings outside the checkout). Write the surveys'
answers into the draft rather than editing it by hand:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record fill <scratch>/jig-audit.next.yaml <scratch>/answers-<n>.txt
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record merge <scratch>/jig-audit.next.yaml <scratch>/part-<n>.yaml …
```

`fill` reads answers, one per line (`M1/ci-runs-gates-on-pr: mechanical | .github/workflows/ci.yml`);
`merge` takes copies of the draft that subagents filled. Both refuse unknown
criteria, a probe's score changed (except a probe's `absent` turned
`expected-absent`, where the shape rules the practice out), and two answers
that disagree, and say what is still unscored. Before accepting a survey's answers, verify a sample
against the files: every `mechanical` score and one claim per module.
Score from the survey
results; read the files yourself where a survey did not settle a criterion. A
survey that reports a required criterion unresolved, because evidence that
could change its score could not be read (an unchecked host channel, or a
setting only an administrator can see), has not answered it: close the gap
yourself, and if you cannot, stop and report the audit incomplete, naming the
criterion and the evidence you could not read. A criterion that evidence
cannot change is scored as usual. A
probe's `absent` stands unless you find what the probe could not see; then
score it and replace the evidence with your own. Evidence beginning `probe: `
marks a score the probe decided, and the sheet credits the probe only for
that, so never begin your own evidence with it. Set `shape` (library, application,
service, monorepo, documentation, infrastructure, …): it is what makes `expected-absent`
defensible.

Set `profile`, the maturity the team aims for (`${CLAUDE_SKILL_DIR}/profiles.yaml`:
`solo-lite`, `team-standard`, `regulated-strict`). Keep the prior record's
(or pass the `--declare` option of `score.ts`).
The record holds the team's choice only; a suggestion goes in the report
source, never in both. On a first audit ask the user, without blocking: when
nobody can answer, or they do not know, leave it `null` and
suggest one in the report: take step 1's `suggested_profile` as the report's
`profile` with `source: "suggested"`, and write its `why` from the facts the
suggestion lists. Compliance documents never make the suggestion
Regulated/Strict: say they were found and ask the user to consider it. List in
`profile_conditions` the conditional targets the user says apply (for
example `M12` when several agents work the repository in parallel
workspaces), and set `heading_to` when the user says where the project is
growing (a prototype becoming a product, a product entering a regulated
market).

Stay proportionate: the profile is the user's dial, not yours. When you
suggest one, suggest the lightest that the facts you observed support, and
never Strict by default. If the facts suggest the project has outgrown its
profile (more contributors, a deploy environment that appeared, a compliance
document), list each in the report source's `profile.signals` with its
evidence (step 5): the sheet shows them beside the profile as reasons to
revisit the dial, never as findings.

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record check <scratch>/jig-audit.next.yaml
```

Repeat until it reports the record complete. It also warns of evidence
naming a path or line the audited commit does not have. Code identifiers,
the audit's scratch files, files the evidence proposes or says are missing,
and the plugin's own scripts named as the plugin's are not read as paths. `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record summary <record> --profile <id>` shows the targets and gaps under a profile without
changing the record, to explore a suggestion.

## 4. Compare with the last audit

When `.config/jig-audit.yaml` exists, save the committed record to the
scratch folder first, and use that copy as the prior in this step and the
next: step 6 copies the new record over `.config/jig-audit.yaml`, and a
comparison or render after it would compare the record with itself. Read it
at the audited commit, `<commit>` below (`HEAD`, or the `--at` revision):

```bash
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdout-file <scratch>/jig-audit.prior.yaml -- git show <commit>:.config/jig-audit.yaml
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record compare <scratch>/jig-audit.prior.yaml <scratch>/jig-audit.next.yaml
```

It lists criteria fixed, regressed, still open, new, and added by Jig since the
prior audit's plugin version; configuration fields added since; and each
declined recommendation as **held** (do not recommend it again; check its
`revisit_when` condition yourself, and when it now holds, set the entry's
`revisit_after` to today in the draft record and say why in the summary: that
makes it due, and the sheet accepts the recommendation; when the entry
names a `config/` finding, also save the fit report again against the draft,
`bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdout-file <scratch>/fit.json --stdout-exit-code 1 -- bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit config-fit --json --record <scratch>/jig-audit.next.yaml`
(with `--offline` if step 1 used it), since step 1's report still holds that finding back), **due** (its revisit date has passed: recommend it again), **resolved**
(every criterion it names now passes, and it names no configuration finding:
drop the entry) or **stale** (a criterion it names no longer exists: ask the
user). It reports a criterion that moved into or out of `not-examined` apart, as
examined since or no longer examined, never as fixed or regressed. Against a prior record that examined every
criterion, the criteria a narrower profile leaves unexamined are counted in
one line; their prior scores stay as comments in the draft. The comparison refuses a draft that `record.ts`’s `check` operation finds incomplete.
`config-fit.ts` already leaves out the configuration findings the record
declines, except errors, which no decline hides.

## 5. Report: the audit sheet

Write the report source, `<scratch>/jig-audit.json`, as
`${CLAUDE_SKILL_DIR}/references/report-sheet.md` describes: the summary, what
was examined and what could not be checked, the stack, the recommendations
(each with an id, the refs the record would use to decline it, the finding,
the action in the repository's own tools, evidence, leverage and effort), the
drift findings and the terms a newcomer needs. Rank recommendations by
leverage × effort; `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record summary <scratch>/jig-audit.next.yaml` gives
each module's level and, with a profile, its target and gap. Recommend toward
the target: the sheet groups what lies beyond it as *as you grow* (needed for
`heading_to`) or *optional*, so write those only where they are worth knowing
about. Give a recommendation a `lighter` option wherever a lighter way gets
most of the benefit, usually writing the rule down before building a gate.
Every gap within the target (a criterion there that does not meet its bar)
should be moved by some recommendation's refs or left on purpose:
`bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit report validate <scratch>/jig-audit.json --record <scratch>/jig-audit.next.yaml --fit <scratch>/fit.json`
warns of each gap neither covers, and the sheet lists them. Add a
recommendation for each, or list it under the source's `left_on_purpose`
with the reason and when to revisit it. Mark a recommendation only a
repository administrator can carry out (a host setting) `needs: "host-admin"`.
`--profile <id>` on `validate` and `render` shows the report under another
profile without changing the record.

On a re-audit, the trend needs the older records, which the committed
record's history holds. List the commits that changed it, from the audited
commit back, and write the record at each but the most recent, which is the
prior step 4 saved:

```bash
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" -- git log --format=%H <commit> -- .config/jig-audit.yaml
bun "${CLAUDE_SKILL_DIR}/../../shared/command.ts" --stdout-file <scratch>/jig-audit.<sha>.yaml -- git show <sha>:.config/jig-audit.yaml
```

Then:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit report render <scratch>/jig-audit.json --record <scratch>/jig-audit.next.yaml --fit <scratch>/fit.json [--prior <scratch>/jig-audit.prior.yaml [--history <scratch>/jig-audit.<sha>.yaml]…] --out <folder>
```

It refuses a recommendation whose refs the record does not know or the team
declined, and history it cannot order: a record dated after the prior, or two audits of one day (the same date, commit and scores are one audit, whatever decisions were recorded since). It writes `jig-audit-<date>.html`, the audit sheet, and
`jig-audit-<date>.md`, the same report as text. Give the user the sheet's
path: they read it in a browser, mark each recommendation **accept**,
**refine**, **decline** (with a reason and a condition for revisiting) or
**this is wrong**, and paste the copied decisions back (step 7). Write both
files to the scratch folder unless the user names a folder, never to a
tracked path: they list paths and settings a team may not want published.
Unattended, the Markdown twin is what the next reader opens; say where both
are. Print a short summary in the
conversation as well: the levels, the three moves that matter most, and the
sheet's path.

## 6. Record

Copy the completed draft over `.config/jig-audit.yaml`. Do not commit or push
unless the user asks; when they do, the record goes in its own commit.

## 7. Record the team's decisions

When the user pastes an `audit_feedback:` block, save it to the scratch
folder and run:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record apply-feedback <scratch>/decisions.yaml --report <scratch>/jig-audit.json
```

(`--dry-run` shows the plan without writing.) It refuses a block written for
another repository, commit or report, accepted or refined work on a
criterion the record holds declined, a `profile_conditions` module that is
not a conditional target of the profile that will apply (or of
`heading_to`'s), and a `scores` entry naming a criterion the record does not
hold. Otherwise it adds each decline to the record's `declined` list with
its reason and revisit condition (a decline of refs the record already
declines renews that entry), sets the profile when the team changed it,
replaces `profile_conditions` with the team's list when the block has one
(removing it when the list is empty), and prints the accepted and refined
work, ranked as the sheet's Start here ranks it. Offer to apply that list
together (step 8), or to file it as tracker items. For each **this is
wrong** on a recommendation, and each entry under `scores` (the team says a
criterion's score itself is wrong), it prints a calibration note and leaves
the score as it is: re-examine the criterion with the team's note, correct
the score and its evidence in the record if they are right, and tell the
user the audit misjudged it: that is a defect in Jig's criteria or probes,
worth reporting. A profile the team chooses that reaches criteria the audit
left `not-examined` is refused until they are scored: score them in the
record, then apply the block again.
A decline the user gives in conversation instead goes under `declined` by
hand, with the same fields (`revisit_after`, a date, is optional).

## 8. Apply recommendations (only when asked)

Applying is a separate step, never part of an audit. For `apply <ref> …`,
or a request that asks for the changes in the same session as the audit:

1. Read each recommendation from this session's report source, or from a
   saved sheet the user names (`bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit report extract <sheet.html>`). The record
   holds scores and declined recommendations, not the recommendations
   themselves, so without a report run the audit first (steps 1–5).
2. Group them into as few pull requests as possible: one, unless part of
   the work needs its own decision by a person or the change would exceed the
   repository's size budget; then split by area, never one pull request per
   recommendation. Recommendations of one audit touch the same few files (the
   instruction file, the changelog, the configuration), so separate pull
   requests conflict with each other at every merge. Put new practice detail
   in the document it belongs to and link it from the instruction file,
   rather than growing the instruction file.
3. Leave the audit record's scores of existing criteria as they are: the
   record scores the commit it audited, and the next audit scores the change.
   Commit the record before the applied changes, in its own commit. Name in
   the pull request description the criteria each recommendation targets,
   and give each applied recommendation, and each drift entry fixed,
   `status: "applied"` and `applied_in` in the report source, so the sheet
   shows it done rather than open. `applied_in` may name the commit until
   the pull request exists; once it is opened, name the pull request and
   render the sheet again, with the prior step 4 saved. A change that adds, renames or removes a criterion updates those
   criteria's entries in the record too, scored against the audited commit.
4. Create a branch and plan each pull request with `do-item`'s policy:
   `bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" skill do-item pr-plan open` (and
   `branch` first when the change belongs to a tracker item). Follow what it
   prints: base, draft or Ready, labels, title convention, template. Its
   size leaves the audit record out, and says so.
5. Make the change, run the repository's gates, and open the pull request.
   Offer `/jig:drive-pr` on it.

Unattended (no decisions from the team), apply only the first two tiers,
and list the rest in the pull request as left for a person. Before applying
either, read the repository's own rules on who may change a path: its
`CODEOWNERS` file, and any protected-path or skeleton inventory its
instruction files name (paths whose change needs a decision record, say).
Leave a change to such a path for a person too, naming the rule that
reserves it.

1. **Drift fixes**: a statement the repository contradicts (a stale path, a
   wrong count, a retired tool named), where the repository shows which
   side is right.
2. **Written rules**: documentation-only recommendations, at the
   `convention` rung.
3. **New gates**: code that can block someone's change; only with the
   team's decision.
4. **Host and policy changes** (`needs: "host-admin"`, branch protection,
   reviewers, turning a habit on for everyone, deleting anything): never
   without a person. When the repository's documents and the host disagree,
   either may be right: report it, change neither.

## 9. Several repositories

For `portfolio`, use the records the repositories already committed; audit a
repository again only when its record is missing or older than the commit
being compared. Then:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill audit record portfolio <name>=<path> <name>=<path> …
```

and follow `${CLAUDE_SKILL_DIR}/references/portfolio-methodology.md` with
`references/portfolio-report-template.md`.

## Rules

- No finding without file-path evidence, or the search that found nothing.
- A setting you could not read is **unchecked**, never assumed.
- Do not repeat a declined recommendation while it is held.
- Read-only: the audit writes only `.config/jig-audit.yaml` in the repo;
  the sheet and its text go to the scratch folder unless a folder is named.
