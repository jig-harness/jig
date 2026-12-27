# `/jig:audit`: where a repository stands

A team adopting delivery practices needs to know which ones it already has,
which matter most to add, and, months later, whether what it adopted still
holds. Without an audit it guesses: practices that exist only as a sentence in
a document look the same as practices a check enforces, a gate that quietly
stopped running goes unnoticed, and every review of the practices starts from
nothing because no one wrote down what the last one found.

`/jig:audit` points an agent at a repository and returns an audit sheet: a
polished HTML report of where the repository stands against the profile the
team aims for, with prioritized, actionable recommendations the team accepts,
refines or declines in place and hands back to the agent. It is the brownfield entry point
([principle 6](https://github.com/jig-harness/jig/blob/main/principles/06-audit-first.md)),
and because it records what it found in the repository itself, every later run
is a regression check: it reports what was fixed, what slipped, and what Jig
added since, and it does not repeat a recommendation the team declined.

## What it does

1. **Configuration fit** (a script). Checks the repository's
   `.config/jig.yaml` against the plugin's
   [configuration schema](config-schema.yaml) and against the repository:
   unknown, refused, retired or deprecated fields, wrong types, commands and paths that
   do not exist, required checks that never run, a tracker that cannot be
   reached, configured GitHub, Jira or Linear facet stores that cannot be used
   (on Jira, a facet's field missing from the create screen of an issue type
   Jig files),
   Jira's estimate of the open issues before and after the configured
   pool issue-type scope (one estimate request each, which the transport may resend after a transient failure, given a few seconds before the
   counts are reported unchecked), declared values the repository contradicts (`stacking: none` with
   stacked pull requests open), tracker labels its label taxonomy does not
   define (including the issue labels `do_item.agents.labels` routes to
   agents), `agent:` labels of the taxonomy left unrouted where others are
   routed, a comment-only scheduled sweep missing `--position <file>` (so
   issues past the read cap are never reached), and settings its shape suggests. It also reports what a run
   would trip over: a checkout behind its integration branch, a leftover
   `groundwork` configuration, `.context/` not ignored, a tracker command
   that resolves nowhere, a gate command that runs less than CI, and an AI
   reviewer that is posting without being named for `drive-pr` (or named
   without posting). It also
   gathers what a profile suggestion rests on (how many people commit, CI
   that deploys or publishes, documents that name a compliance regime) and
   names the lightest profile those facts support, with the other profile
   the facts could support when they sit near a boundary.
2. **Surveys.** Read-only surveys of the repository's practices, run in
   parallel where the agent can: agent scaffolding, documentation governance,
   automation and enforcement, review and learning loop. Each survey also
   scores its own modules' criteria, in a form the record tools write into
   the draft (`record.ts`’s `fill` operation, `record.ts`’s `merge` operation); a small repository is
   surveyed by the agent itself. Where work runs in parallel, the audit also
   runs the sibling `resolve-conflicts` skill's read-only history report for
   the last 30 days as M12 evidence. It preserves the window and coverage
   limits; retained reports and hotspot decisions show whether the target
   already practices measurement. The audit's own run does not confer that
   score. Unsupported git or a failed replay is unchecked evidence. A
   historical snapshot is scored from its recorded evidence, since current
   refs and clone-local events cover a different population.
3. **Maturity scoring.** Every criterion of every module
   ([criteria](criteria/README.md)) is scored on the enforcement ladder with
   file-path evidence. A criterion that names a fact a file search can rule
   out carries a *probe*: when the fact is missing, the script scores it
   `absent` itself. Given the profile, the draft leaves the criteria beyond
   its target *not examined*, so a light profile costs a light audit.
4. **The record.** `.config/jig-audit.yaml` in the audited repository: the
   plugin version, the date and commit, the profile the team aims for, each
   criterion's score and evidence, and the recommendations the team
   declined, each with its reason and the condition for revisiting it. The
   next audit compares against it.
5. **Profiles as targets.** [profiles.yaml](profiles.yaml) gives each profile
   (Solo/Lite, Team/Standard, Regulated/Strict) a target level per module and
   the order to adopt modules in, so the audit shows each module's target and
   the criteria left to reach it.
6. **The audit sheet** ([format](references/report-sheet.md)): one
   self-contained HTML file, with the same report as Markdown beside it. It
   opens with the summary and a maturity map against the target, then the
   moves that matter most, what changed since the last audit (with each
   module's level across older records), the recommendations by module and
   the gaps within the target none of them covers, every criterion with its
   evidence,
   configuration fit (with a starter configuration where one helps), drift,
   and exactly what was examined and what could not be checked. Every mark
   and module chip explains itself in a popover, and a guide inside the same
   file explains Jig, its modules and profiles, and how to read the sheet,
   for a reader who has never met Jig.
7. **Decisions.** In the sheet the team marks each recommendation accept,
   take the lighter option, refine, decline (with a reason and when to
   revisit) or *this is wrong*; can flag any criterion's score as wrong; and
   can change the profile and which of its conditional targets apply. It
   copies the decisions as one block. Pasted back to the agent,
   `record.ts`’s `apply-feedback` operation records the declines, the profile and its
   conditions, prints the accepted work ranked as the sheet's Start here
   ranks it, and prints every *wrong* as a calibration note without
   changing a score.
   Workflows with setup steps before the sweep require manual confirmation.
   The audit reports those schedules as advisory.

The audit is read-only: it writes the record and nothing else. Applying a
recommendation is a separate request (`/jig:audit apply <ref> …`) that applies
the accepted recommendations together, in one pull request unless part of the
work needs its own decision, through `do-item`'s pull-request policy. A
request that asks for the changes in the same session (such as "optimize
this repository for Jig") may apply, without the team's decisions, only drift
fixes and written rules, and none to a path the repository's own rules
reserve (`CODEOWNERS`, a protected-path inventory); new gates and host
settings wait for a person. The sheet then shows each applied
recommendation, and each drift entry fixed, as done.

### Provider allow list

The dispatcher enforces the repository's [provider allow list](../../CONFIGURATION.md#dispatch)
before launching a session that sends repository text to a model provider.
That gate belongs to [M1 — Gates & enforcement ladder](https://github.com/jig-harness/jig/blob/main/modules/M1-gates-enforcement-ladder/README.md).
Configuration fit checks the list's format through the dispatch configuration parser.
No maturity criterion scores the list because its presence depends on the accounts
the repository chooses to use. Under the local dispatcher, omitting it or
setting it to `null` admits only Claude and OpenAI subscription accounts, and
provider accounts require the list to name their provider. Under a
[hosted Hub](https://github.com/jig-harness/jig/blob/main/packages/hub/README.md#several-agents-at-once),
omitting it or setting it to `null` restricts no provider. An empty list
refuses every account under both.

## Run it

Install the [plugin](../../README.md#install-the-plugin), open an agent
session in a full clone of the repository, and run `/jig:audit`. Nothing needs
configuring: the audit reads `.config/jig.yaml` when there is one and reports
"not configured" when there is not. It uses `gh` for the repository host's
settings (branch protection, required checks, recent pull requests) and the
tracker adapter for one read; without them it marks those questions
unchecked.

Open the audit sheet it writes, mark your decisions, press **Copy
decisions** and paste them back into the session. Commit the record. Run the
audit again after a few weeks of work, or after updating the plugin: the
sheet then starts with what changed.

A decline is kept in the record (the sheet writes this for you):

```yaml
declined:
  - refs: [M1/precommit-autofix-hooks]   # criteria (M<n>/<id>) or config/<finding id>
    reason: The editor formats on save and CI checks formatting.
    revisit_when: Formatting failures reach CI more than once a month.
    revisit_after: "2027-04-01"           # optional
```

Later audits leave it out until the condition holds, the date passes, or the
criteria it names pass on their own.

For several related repositories, `/jig:audit portfolio a=<record> b=<record>`
compares their committed records instead of auditing each again
([portfolio method](references/portfolio-methodology.md)).

## Contents

| Path | What it holds |
|------|---------------|
| [SKILL.md](SKILL.md) | The procedure the agent follows |
| [config-schema.yaml](config-schema.yaml) | Every `.config/jig.yaml` field: type, readers, `since`, deprecation |
| [profiles.yaml](profiles.yaml) | Each profile's target level per module, and the adoption order |
| [criteria/](criteria/README.md) | Each module's maturity criteria and probes, and their format |
| [references/methodology.md](references/methodology.md) | The audit method, step by step |
| [references/survey-prompts/](references/survey-prompts/) | One read-only survey prompt per practice area |
| [references/report-sheet.md](references/report-sheet.md) | The report source an audit writes, and the sheet rendered from it |
| [references/portfolio-methodology.md](references/portfolio-methodology.md), [portfolio-report-template.md](references/portfolio-report-template.md) | The comparison pass over several repositories |
| [calibration/](calibration/) | Audit runs against real repositories, kept as worked examples |
| `skill audit config-fit` | Configuration fit (`--offline`, `--json`, `--draft` for a starter configuration); the values it suggests, and the starter itself, come from the plugin's shared detector (`shared/detect.ts`) |
| `skill audit report` | `validate`, `render` and `extract` of the audit sheet |
| [`report/lucide/`](https://github.com/jig-harness/jig/tree/main/packages/harness/src/skills/audit/report/lucide) | The icons the sheet draws, vendored from [Lucide](https://lucide.dev) under the ISC licence (its `LICENSE` beside them) |
| `skill audit score` | The scoring checklist, the draft record (`--profile` to leave criteria beyond the target unexamined, `--declare` to record that profile as the team's choice, `--at <rev>` to score a commit while the checkout has changes), and `--check` of the criteria |
| `skill audit record` | `check`, `compare`, `summary`, `fill`, `merge`, `portfolio` and `apply-feedback` over records |

## Release tracker labels

Configuration fit checks `followup.release_item_labels` against the schema
and the follow-up settings parser. Both accept omission, null or a list of
nonblank label names, including an empty list. The tracker checks its label
requirements when the dispatcher files the item. The maturity criteria and
their probes assess post-merge obligations (M7), tracker practices (M9), and
release verification (M16). Label names for the item are repository
configuration and do not affect those scores.

## Changing it

- A new configuration field goes into [config-schema.yaml](config-schema.yaml),
  [CONFIGURATION.md](../../CONFIGURATION.md) and the skill that reads it in one
  pull request, with `since:` the new plugin version; the audit's tests fail
  when the schema and CONFIGURATION.md disagree, or when the schema's value
  sets differ from the reading skills' own.
- A new or changed criterion follows [criteria/README.md](criteria/README.md);
  a new one carries `since:`.
- A value the configuration fit should derive from the repository goes into
  the shared detector (`shared/detect.ts`, beside `skills/`) with its tests,
  so every skill that reads the repository's values finds it; what the audit
  says about it stays in [`config-fit.ts`](https://github.com/jig-harness/jig/blob/main/packages/harness/src/skills/audit/config-fit.ts).
- A run that exposes a gap in the method updates the survey prompts or the
  methodology, and the run is kept under [calibration/](calibration/).
