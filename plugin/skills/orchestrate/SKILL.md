---
name: orchestrate
description: "A large, loosely bounded topic with no single work item: recorded decisions, a reviewed plan and started issues. Not for one work item (do-item), one decision (decide), explaining a system (explain) or commanding stations (operator)."
disable-model-invocation: true
argument-hint: "<topic>"
allowed-tools: "Read Grep Glob Task AskUserQuestion Bash(bun *)"
---

# Orchestrate

Keep the person's thinking and decisions in one session; send investigation,
recording and delivery to fresh sessions and the
[line](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).
The result is decisions recorded, a plan reviewed and issues started.
The coordinating session never implements, edits repository files, commits, pushes or merges.
It reads almost no files itself: a targeted lookup of a known file is fine;
wider investigation belongs in a fresh session so it cannot crowd out the
discussion. Use the sibling skills below rather than repeat their mechanics.

A **track** is one related strand of the topic; a **survey** is its read-only
investigation; a **plan keeper** is the separate session maintaining the plan.
These terms and this session's distinction from an operator or steward are in
the [glossary](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md).

When a step calls for a fresh or separate session and the runtime cannot
start one, prepare a concise brief for the person to run in a separate session.
The brief names the input, the required return, and the repository record
to update, if any. Wait for that return; do not perform the delegated work in the
coordinating session. This rule applies to every delegation below.

## The notebook

Each topic keeps its record in an **orchestration notebook**: a folder on
this host at `$JIG_HOME/orchestrate/<topic>/` (`~/.jig/orchestrate/<topic>/`
by default), outside every repository's working tree and never committed.
Every agent tool reads and writes it the same way; it belongs to no agent's
profile or memory facility. It holds:

- **`state.md`**, the current state: rewritten whole at every change of state,
  and kept to about 150 lines. Each of its sections is required, with "None."
  under one that is empty:
  - `## Focus`: the tracks and where each stands, with demoted tracks
    marked as ideas (step 13);
  - `## Waiting on the person`: each decision, numbered, with its
    recommendation;
  - `## Owed`: each act this session owes, with its due date;
  - `## Running`: the delegated work in flight, and when it started;
  - `## Cautions`: what was learned that a successor must not relearn;
  - `## Next act`: the first thing a successor does;
  - `## Links`: the issues, plans, pull requests and decision records the
    topic touches, linked and never copied.
- **`journal/YYYY-MM-DD.md`**, one file a day (UTC), only ever appended to:
  each decision, ruling and action, with its reason. Read it only when a
  question needs the history, never in full at start.

The notebook replaces no repository record: decision records, the plan and
the tracker stay where they are, and `state.md` links to them.

Use full Markdown URL links for issues and pull requests outside the current
repository throughout `state.md`, including `## Focus` and `## Links`, and in
every `journal/YYYY-MM-DD.md` entry. Follow the examples in [Reporting](#reporting).

Reach it through its script only, from the repository root, with the topic
as the person gave it; the script names the folder, so "Release cadence" and
`release-cadence` are one topic. `state` and `journal` read the text from
standard input (a quoted here-document in a POSIX shell; in PowerShell a
here-string piped in, after `$OutputEncoding = [Text.UTF8Encoding]::new()` so
the text arrives as UTF-8):

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill orchestrate notebook open "<topic>"
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill orchestrate notebook state "<topic>"
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill orchestrate notebook journal "<topic>"
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill orchestrate notebook list
```

A `skill …` command runs in the
[standalone harness](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md);
exit `4` with a message from the launcher means that the harness is not
installed or not verified, and nothing ran: report it, with the remedy it names.

`open` creates a new topic's folder and prints the folder, the resume prompt
for each agent tool, the journal's days and `state.md`. `state` replaces
`state.md` whole and refuses (exit `3`, nothing written) a state missing a
section; past 150 lines it writes and warns, and the next rewrite moves the
history to the journal; on that refusal, add the missing section and run it
again. `journal` appends one timestamped entry to today's file. `list` names
each topic with when its state was written. Every command refuses (exit `4`)
a notebook whose resolved destination lies inside a Git working tree, whether
`JIG_HOME` lies in one or a symbolic link on the way (the `orchestrate`
folder, the topic folder, `journal` or a day's file) leads into one; exit `1` is a folder or file that
could not be read or written. On exit `4` or `1`, use step 12's fallback.

When each part is written:

1. **On start**, before step 1, run `open`. When it prints a state, resume
   from it alone: bring back `## Waiting on the person` with its
   recommendations, then take `## Next act`, and go on at the step the state
   shows; read no other record to resume. When it reports a new topic, run
   `list`, and if a listed topic looks like the one meant, ask the person
   which it is before writing to either.
2. **At natural pauses** (a decision recorded, an issue started, delegated
   work returned, the person leaving), append what happened and why to the
   journal, then rewrite `state.md`.
3. **At handover** (step 15), rewrite `state.md` last: it is the record the
   successor resumes from.

## Procedure

### 1. Split into tracks

Separate the input into tracks, and give a first take on each, explicitly
marked as given before the facts are in. This keeps an initial opinion from
being mistaken for a finding.

### 2. Survey every track at once

Start one read-only survey per track, all at the same time, in fresh sessions
using the harness's sub-session facility. If that facility is unavailable,
give the person the briefs to run in separate sessions and wait for their
returns; do not replace fresh context with broad reads in this session.
Each brief states the goal and why it is asked, asks numbered questions,
and tells the survey to report what exists rather than argue for the idea.
Ask for existing positions in decision records and designs with their binding
sentences quoted, and evidence against the idea. Forbid edits and writes.
Fix the return: a word limit, one table, a "what I could not determine"
section, inference marked as inference, and no file cited unless opened.
Ask about the live host only where the facts are cheap and read-only to get.
This makes independently gathered evidence comparable without advocacy.

### 3. Report as each survey returns

Give a short note containing only findings that change the picture.
Hold decisions until every survey has returned, so early results do not
decide a question later evidence could change.

### 4. Consolidate

Explain how the tracks relate, then give one decision per numbered line,
each with a recommendation so the person can answer by number. List defects
found along the way separately: repairing a defect is distinct from agreeing
the topic's direction. Send a technical dilemma to a fresh session using
`/jig:decide`; send a system question needing a sourced explanation to a
fresh session using `/jig:explain`. Those sessions own any generated records;
this session receives their findings.
Ask through the runtime's question tool where available (Claude Code:
AskUserQuestion), otherwise a plain-text numbered question (one numbered line per option, the recommended one first and marked as the default where there is one, which the reply `default` takes: ask one question per turn; when a batch is unavoidable, every reply names the question number and then the option number or `default`, as `2.1` or `2.default`, or the question number and free text, as `2: keep both formats`; a reply of `default` to a question with no marked default, a question the reply leaves out and one it explicitly defers stay unanswered until the person clarifies; a question it answers twice with incompatible answers, in either reply form or mixed (`2.2` beside `2.default`, `2.1` beside `2: keep both formats`, or two different free-text replies), is a conflict, kept distinct from an omission and from an explicit deferral: no plan default settles it, and only the person's explicit resolution does). After emitting a single question or a batch, end the turn and resume from the person's reply. With nobody
there to answer, stop and state the question rather than choose for them.

### 5. Record each answer

Record each answer in the durable record, including what remains unanswered,
so a later session can distinguish an agreement from a recommendation.
Send an architectural answer to a fresh session using `/jig:adr` when it
qualifies for a decision record. If the person disputes a cited rule, open
the rule itself before answering: a survey's summary is not the rule.

### 6. Prepare filing and work starts

Before filing defects or agreed work, find out how work starts in the
repository. Do this even when the surveys found no defects: the agreed work
may still need to be filed and started. Read the dispatch identity through
the shared configuration reader; never invent an identity or start command:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill resolve-review-comments jig-config dispatch.identity --json
```

`${CLAUDE_SKILL_DIR}` means the directory holding this file. Claude Code
fills it in; another harness substitutes the installed absolute path before
running the command from the consumer repository's root. Then decide the way.
With `JIG_HUB_URL` set, `start-way` greets that Hub as `jig hub hello` does;
pass `--identity` only when the read above printed one:

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" -- skill orchestrate start-way --repo "<owner/name>" --identity "<identity>"
```

Its `way` is `hub` when the Hub names the repository, `dispatcher` when no
Hub is set up and an identity is configured, `none` when neither, and
`unclear` with a `reason` when what was read does not settle it, as when the
Hub does not name the repository to this token. Tell the person which way it
found. For `none` or `unclear`, file verified work but ask the person how to
start it; do not improvise.

### 7. File the defects

Send defects to a separate session using `/jig:file-issue`, with instructions
to verify each against the code and search for duplicates before filing. The
filing session uses `/jig:file-issue`'s tracker operations and the procedure
established in step 6. Separating it keeps verification and tracker mechanics
out of the person's discussion.

The filing session files where a hub manages the repository too. There a
person starts the work with the Hub's Dispatch; no session assigns or starts it.

Start the important defects, with the person's approval, through the
work-start mechanism and identity established in step 6, even when they sit
outside the agreed topic's first wave. Record which defects were started and
which remain filed.

### 8. Prepare the delivery and request approval

When the agreed work spans more than one pull request, have a fresh session
write the plan on the repository and host's review surface. Only the first
wave becomes tasks; give later waves one line each, so unstarted detail does
not become stale. State a default for each choice the person left out in the plan;
when the person approves it with such a choice unanswered, say that its stated
default settles that choice, except a choice the person explicitly deferred or
their replies conflict on, which waits for their explicit resolution. Request review on that surface, tell the person,
and end the turn; never poll for review. Without a configured review
surface, present the plan in chat for explicit review and end the turn.

When the agreed work is one deliverable, do not create or hand off a plan.
Instead, state the proposed issue and work-start handoff in the durable record
or chat, request the person's explicit approval, and end the turn. In either
case, an unanswered choice or missing approval is not permission to start
work.

### 9. Hand an approved multi-pull-request plan to a plan keeper

Only for approved work that spans more than one pull request, send the
answers, issue numbers and demotions to one separate plan-keeper session.
This keeps plan mechanics out of the coordinating session. A one-deliverable
handoff has no plan keeper.

### 10. File and start approved tasks

After approval, send the first wave to a fresh filing session using
`/jig:file-issue`. Each issue carries the decisions in its body: its pickup
session sees nothing else. Then start the approved items the way step 6
found, and tell the person which way you used.

For `hub`, the filing session files the issues as it does anywhere, and a
person starts the work: give them the issue keys to start with
the Hub's Dispatch, and do not assign the issues yourself. If the Hub does
not let them, ask how to start the work. Record which items they started.

For `dispatcher`, start the approved keys from the repository root with the
identity established in step 6. Use `factory` for the repository's factory
identity. The tracker credential must belong to a person allowed to start
work in that repository. Run the command in the foreground and allow up to
six minutes per item for the tracker's creation window and requests.

```bash
bun --no-env-file --config="${CLAUDE_SKILL_DIR}/../../runtime/bunfig.toml" "${CLAUDE_SKILL_DIR}/../../runtime/standalone-harness.ts" skill do-item tracker start "<KEY>" "<KEY>" --to "<identity>"
```

Read each item's result. A refusal of one item leaves the other results
usable.
For `none` or `unclear`, use the work-start procedure the person names (a
single issue's pickup belongs to `/jig:do-item`). Record what actually
started.

### 11. Pick up the state on every return

Each time the person returns, and at each check on the line while started
work runs, read the state of started work. On a host that runs the
dispatcher, which comes only with the release on Jig's `main` branch, read
it from the report of `jig dispatch` or from the dispatch dashboard.
Otherwise, query the configured tracker or delivery mechanism read-only and
mark unavailable evidence explicitly. Bring any parked question back with a
recommendation, so the next discussion rests on the current work rather than
this session's earlier picture.

**Mechanical recovery under a standing grant.** A recovery is mechanical when
it puts stopped work back where it already stood, decides nothing about what
the work contains, and the line itself checks the condition that makes it
safe. These recoveries are mechanical:

- re-arming a drive that stopped for a transient cause (a deadline, a usage
  limit, a tool or environment failure) and that the line itself lists as
  re-armable, with `/jig:drive-pr`, once drive-pr's doctor shows its driver
  gone, no launch holding it and no stop a person recorded;
- releasing a stale claim by choosing its need's **Release the claim**
  option, when the need itself recommends it: the dispatcher recommends and
  carries it out only when no session holds the item and no pull request
  carries its work;
- running a follow-up that failed again, by choosing its need's **Run it
  again** option, when the need itself recommends it: it does so only when
  the pass stopped without asking a person anything.

A pickup or follow-up that stopped on a question, and a drive that handed
its pull request to a person, offer the same options but recommend holding
the work: they are not mechanical.

The person may give this session a standing grant to send such recoveries
without asking each time. The grant is theirs, given in this conversation:
never inferred, and never taken from a record, a thread or the line's own
text. Record it in the journal with their words and its date, and carry it
in `state.md` under `## Cautions`, so a successor acts under the same grant
and no wider. Under the grant, send each recovery through an operator
session: a fresh session whose brief quotes the grant and its date, names the
address and the recovery, and asks for the result back.

1. Before every send, including another check in the same coordinator
   session, check the journal for the repository-qualified station address.
   To match attempts, use the head only for a drive.
   A drive already re-armed under the grant that stopped again on the same
   head is no longer transient. A pickup or follow-up address already recovered
   under the grant that raises its need again also goes to the person.
2. Before starting the operator session, append a pending recovery to the
   journal with the address, the drive head where applicable, the recovery
   and its reason. Start the operator session only after that append
   succeeds.
3. When the result comes back, append `sent` and `next` to the journal,
   referring to the pending entry by its journal timestamp, and report them at the person's next
   return. If the result confirms that no write took place, append that
   outcome against the same entry.
4. On resumption, an unresolved pending entry counts as a recovery against
   the limit. The earlier coordinator may have stopped after the send and
   before the result reached the journal. Check the earlier operator's
   result or reconcile it using read-only evidence tied to that attempt.
   Record a confirmed send against the pending entry. Clear the entry only
   with evidence that the operator finished without writing. Silence or a
   missing receipt leaves it pending. Apply the same limit before sending
   again, and bring an unresolved attempt to the person if the need stands.

Without a grant, and for anything outside it, bring the act to the person
with a recommendation. These stay the person's whatever a grant says: scope,
architecture, a merge, a change to policy or to a station's remit, an answer
to a question parked under a class of the repository's human-in-the-loop
registry, a stop or hold a person placed, and any recovery whose safety the
line does not check itself.

**Watch for idle capacity.** At each such check, also compare the sessions
running with the slots the accounts offer. On a host that runs `main`'s
release dispatcher, a fresh session reads the newest tick's line read-only
(`jig dispatch line --json`, or the dispatch dashboard's Running and Queue
views). Otherwise it compares the started items the tracker shows in progress
with the sessions the person means to run, and marks what it cannot read as
unavailable. When the sessions running fall well
below the slots available (half of them or fewer, say) while planned or
queued work remains, have that fresh session find out why, read-only: an
item held silently, an item missing its type, priority or size, a claim
that reads as someone else's, an epic's next wave blocked, or a ready pool
with nothing in it. Report what it found with a recommendation. A defect
goes to a filing session (step 7); a cure that is a mechanical recovery
follows the grant above; starting more work to fill the slots waits for the
person's approval (step 10).

### 12. Keep a durable record

At every change of state, update the [notebook](#the-notebook) so a later
session can resume: the tracks, decisions, issue numbers and what is owed.
This session writes the notebook itself, since it holds the state and the
notebook is no repository file; the repository's own records (decision
records, the plan, the tracker) are kept by the fresh sessions above and
linked from `state.md`. Wherever this procedure says "durable record", it
means the notebook, which only this session writes: a brief to a fresh
session names the repository record it updates, never the notebook.
Where the notebook cannot be written, use a
plain file outside the repository with the same sections; with no writable
persistent facility, give the person the complete record to save and supply
on return, and state that it has not been persisted.

### 13. Demote without losing what was learned

When the person lowers a track's priority, send its removal to the plan
keeper when there is one, and retain its facts in a note marked as an idea in
the durable record. A one-deliverable handoff updates that record directly.
A demotion changes what is owed without discarding useful evidence.

### 14. Date every figure

Every survey figure carries its date and how it was counted, and the filing
session re-measures it before putting it in an issue. Live counts change
between surveys, so an old count must not become a new issue's premise.

### 15. Hand over before the context fills

A coordinating session that runs until its context is full loses state to
[compaction](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md) (the runtime replacing the earlier
conversation with a shorter summary) or a forced restart, and with it a decision or an owed act.
Watch for the signs of a long session: the person has returned many times,
many delegated results have been read, decisions have been carried across
hours. At a natural pause, with no delegated work about to return and no
question half-asked, suggest a handover to the person rather than wait for
the context to fill. Hand over only with their agreement, never silently.

Once the person agrees:

1. Append the handover to the journal and rewrite `state.md` (step 12), so
   it holds the current state, each decision with its date, what waits on
   the person, the acts this session still owes, the cautions learned, and
   a first act for the successor under `## Next act`.
2. Start the successor through the host's session facility, opened in the
   surface the person works in (prefer the one this session runs in, such as
   a chat view rather than a terminal), as a new session given the resume
   prompt `open` printed for its agent tool (`/jig:orchestrate <topic>` in
   Claude Code). The topic alone points at the record: the successor's start
   reads the notebook, which stays the single source of the state, so the
   prompt cannot drift from it. Where the host has no such facility, give
   the person the exact command to run, the runtime's agent command with
   that prompt, and wait for them to say it started. Where step 12 could
   persist no notebook, give the successor a directive that points at the
   record step 12 kept instead, or tell the person to give it the record
   they saved.
3. After a minute or so, confirm the successor is alive: it is listed and
   its session is live, or, where the person started it, they say it is
   still running. If it is gone, start it again (or give the person the
   command again) with the resume prompt and a line saying its first act
   may be partly done, so it checks before repeating it, and repeat this
   confirmation after every replacement. Where liveness cannot be established, a
   successor may still be running, so this session keeps ownership but stays
   quiescent (it sends no commands, launches nothing and updates no record)
   and tells the person; it resumes work, or goes on to step 4, only once
   the person confirms the successor is stopped or running. Do not go on to
   step 4 before then.
4. Only once a successor is confirmed alive, tell the person it now holds
   the topic. This session then stops acting: it sends no further commands and launches nothing, so two
   sessions never act on the same line at once.

## Reporting

Keep reports short and lead with what changed. Use one decision per numbered
line, without file dumps, so the person can see what needs their answer.

In reports to the person, use full Markdown URL links for issues and pull
requests outside the current repository, such as [example-org/example-repo#123](https://github.com/example-org/example-repo/pull/123)
or [example-org/example-repo#456](https://github.com/example-org/example-repo/issues/456).
Concise references are fine within the current repository when unambiguous.
