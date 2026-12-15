# Steward: recover routine waits and frame a person's decisions

As throughput grows, stopped work accumulates beside decisions only a person
can make. Without a steward, someone must read every log to tell a passing
failure from a decision and order assigned work whose fields leave ties.

The steward is a dispatcher-launched agent pass. It reads a digest and writes
records from a closed list
([the steward records chapter](../../protocol/steward-records.md)); the next
tick checks and applies them using the dispatcher's launch guards. It can propose another attempt for a transient stop, one fixed
resume for a routine question with a recommended option, a missing priority,
type or size, and the order of items tied under the queue's rules. Each
missing-facet proposal records the steward and its reason on the issue.
The digest's backlog lists which facets the steward can fill. The queue also
includes unassigned items for context. The tick records a refusal for a
facet the digest did not offer, a skip when the issue is no longer writable,
and an applied outcome when the tracker update succeeds.
It frames the act and ask for a need that remains a person's and arrived
with no framing; a need its pass, its drive or the tick already framed as a
decision is left as it is.

The dispatcher gives the pass a private copy of its installed release. The
pass reads the instructions and runs read (which returns a bounded summary
index by default, with `inspect <launch-id> <token> <id>` for full transcript
excerpts, output tails or history on demand), submit and report from that copy,
so vendor cache updates cannot remove its runtime files. If the copy cannot
supply those files, the dispatcher records an installation failure.

A pickup's or a follow-up's run that ended without a closing report, and
whose end its wrapper could not explain, is listed in the steward's digest.
The evidence can be a redacted OpenCode diagnostic or a transcript excerpt
with the last assistant turns and every tool error after the last success.
The steward reads the evidence and records a cause from a closed list, with
a short summary of where the run stopped. The next tick writes that summary
as the steward's closing report on the run's outcome log entry. The steward
writes nothing to the tracker, runs no CI and starts no pass. Its own
unreported runs are recorded by its wrapper.

Without the steward, or once its hourly passes are spent, the run stays
"ended without a report" on the dashboard. The transcript copy's path is on
the dashboard when available, and the OpenCode diagnostic's path is in the
dispatch log. The evidence is kept for seven days after the cause is
recorded, up to the machine file's `receipts_days` limit.

A resume the tick cannot apply is refused once, with its reason, and the
digest then stops offering that pass: the pass framed a decision for a person,
ended done, was already resumed, or holds no single recommended option. A
refusal that depends on something that can change leaves the pass offered:
the autonomy policy's human-decision classes, or a pass the steward named
that is not in its digest or has not ended.

When the tick refuses a rearm, it records the reason on the proposal and
in the tick receipt. Later digests show the refusal while the checked drive
facts still hold, and the steward skips another proposal with the same
target and facts.

Before filling a field, the tick re-reads the assignment and the field after
recording its proposal. A value found nonempty is preserved. Tracker APIs
do not combine that check and the write into one operation: a human edit
between the requests can still be overwritten. Review this limit before
enabling automatic missing-field writes on a shared tracker.

It never merges, answers a registry-class park, re-arms a human stop or hold,
changes configuration, writes implementation code or sends free text to a
session. The tick rechecks current facts and counts retries against the
existing recovery budget. A cause re-armed three times in a week reaches the
reflection store as a proposal for a deterministic rule.

When the ordinary CI re-drive is spent, the steward can propose a
`redrive` for a check that passed on the base or on another run of the
same head. The tick checks the history itself. The owner host opts in
through [`steward.remit`](../../CONFIGURATION.md#the-machines-dispatch-file), and the
repository sets an unattended or wide autonomy ceiling. The usual
recovery budget applies, with at most one extra drive per head and three
per repository in a rolling week. The pull request's stop must be a CI stop
that used its ordinary allowance and has no diagnosis recorded on the current
head (that remains a person's stop), and the repository must have the `rearm`
stage enabled.

A drive that converged can still meet a failed run on its head afterwards.
For it the steward can propose `rerun-checks`, naming the workflow run. The
tick re-runs that run's failed jobs once (the forge also re-runs the jobs that
depend on them, which may repeat side effects the run performs), and only when the run's commit is
still the pull request's head and the forge shows the failure passes: each
failed job passed on the base or on another run of the same head, or the
CI-infrastructure classifier reads the failed log as the infrastructure's. It
then posts a fixed comment on the pull request naming the run and how to
reverse it. The same opt-in applies: `rerun-checks` in the host's
`steward.remit` and an unattended or wide autonomy ceiling, without which the
proposal becomes a need for a person.

The digest also lists failed gate runs and check history for untagged release
needs. A steward may propose a rerun for a listed run on the releasing commit.
The tick checks the current releasing commit and tag before requesting it,
uses the same once-per-run guard as for pull requests, and posts the fixed
comment on the release's tracker item.

With `settle` in the host remit, the steward can propose releasing a claim
after an immediate startup failure or a transient tool failure. The tick
checks that this host made the current claim, that no live holder or linked
open pull request exists, and that the worktree is clean with zero unpushed
commits. A fixed tracker comment records what the tick checked and how to
reverse the release. Every release, a stalled claim's included, needs the
process-holder check: a host that cannot inspect process holders keeps the
claim in place.

With `retry-followup` in the host remit, the steward can propose one extra
follow-up per merged pull request after routine recovery stops on a transient
forge, CLI or network failure. The tick checks the failed run and its marker,
hold and completion labels, and live sessions. The owner host allows three
extra follow-ups per repository in a rolling week. A proposal refused because
that allowance is spent records a reflection finding, where reflection is
enabled. The tick posts a fixed audit comment
before releasing the failed claim marker. A comment listing that fills the
read ceiling leaves the marker in place. Both proposals need an unattended
or wide repository autonomy ceiling to apply.
At attended autonomy, the tick frames a need for a person. The steward's
proposal reasons stay in the host's database.

## Enable it

In the owner host's `~/.jig/dispatch.yaml`, enable `steward.enabled` and add
`steward` to the repository's stages:

```yaml
steward:
  enabled: true
repositories:
  - path: /path/to/repository
    owner: true
    stages: [rearm, pickup, followup, notify, steward]
```

Keep the repository's other machine-file settings when adding these fields.
A pass starts when the repository's judgment backlog holds work no earlier
pass judged: a stalled pickup or failed follow-up with no running session, a
stopped drive a re-arm could resolve, an ended pass recommending a resume, a
queued item missing a facet, a need nothing has framed yet, a run that
ended without a report, a converged drive whose head now fails a check, or a
drive whose CI retry is spent. The list shows examples; the judgment backlog
(`stewardBacklog`) holds the full inventory. An unshown re-arm refusal also starts a pass, so the
steward can see why the tick did not apply it even when the backlog is empty
or already judged. Otherwise, an empty or already judged backlog starts no
pass, and the receipt and the dashboard say which. A person can ask for a pass whatever the backlog holds with
`jig send steward@owner/name start` on the owner host
([the plugin README](../../README.md#telling-a-station-what-to-do)); the
next tick starts it under the same budget and hold, or says which refused
it. The host starts at most three steward passes an hour across its
repositories, under account and host-load admission. It runs on the standard tier's model
for the admitted account's runtime (the `steward` row of `routing.stages`,
else `routing.models`, else the runtime's default: `sonnet` on Claude Code,
`gpt-5.6-terra` on Codex), and has a 15-minute deadline on a standalone host
or a 30-second deadline on a hub-enrolled host. It starts no
interactive session. Digests and submitted records stay in the owner host's
state database; other hosts see resulting launches through the usual claims.

A pass confirms submission even when it proposes no records. An ended pass
that submitted nothing keeps a bounded output tail as untrusted diagnostic
data, and the outcome log names a recognized cause or says it is unknown.
An exit code of zero alone does not count as a submission.

Read the receipt for the steward's launch or why it waited. A person uses
[operator](../operator/SKILL.md) to give commands and
[drive-pr](../drive-pr/README.md) to drive a pull request. The steward is
started by the tick, with its launch-bound token, rather than by hand.
The [agent contract](SKILL.md) lists its record shapes and commands; the
[configuration reference](../../CONFIGURATION.md#the-machines-dispatch-file)
documents the host's settings.


When historical runs without closing reports are the only work awaiting
judgment, the repository waits an hour after its last steward pass. That
leaves room in the host's shared budget for other repositories. New work
that needs other judgments and requested passes still use the host's
ordinary admission rules.
