---
title: "ADR-0014: An address is derived from records, and a request is a record"
type: adr
status: amended
description: "Station addresses are derived from records. In managed mode the hub can own a typed request. A conversation or inbox message grants no authority."
lifecycle: permanent
version: "1.5"
last_updated: 2026-12-29
owner: maintainers
decision_date: 2026-11-05
supersedes: ~
superseded_by: ~
tags: [adr, records, addresses, dispatcher, drive, dark-factory, dashboard]
---

# ADR-0014: An address is derived from records, and a request is a record

**Status:** Amended · **Date:** 2026-11-05 · **Deciders:** Jig's maintainers through pull-request review

## Context

Jig's execution line runs one work item through a row of
[stations](../../GLOSSARY.md) (pick-up, drive, follow-up), and each leaves
records where it works: a claim on the tracker, a ledger and claims on the
pull request, launch records and an outcome log on the machine that
dispatched it ([ADR-0013](ADR-0013-records-not-a-daemon.md)). Where a piece
of work stands is read from those records by several readers, each its own
way, and a person steers the line with a different gesture for each case: an
assignment, a label, an `answer` comment, a mailbox directive.
[The Addresses chapter](../../plugin/protocol/addresses.md) gives every station on a
piece of work one name, an [address](../../GLOSSARY.md)
(`drive@jig-harness/jig#456`), which `jig ask` answers and `jig send`
writes to.

A name that can be asked and told invites a resident holder: an agent per
station kept alive to answer, or a queue an interface posts requests into
and a daemon drains. These constraints weigh against it.

- **A station is held only while a launch runs.** A drive pass lives
  minutes, a pick-up's session an hour; between them the station is empty,
  and a person may ask about it at any time. An answer that needed a live
  session would need one kept alive, compacted and replaced for every
  station of every piece of work.
- **The records already say it.** Who holds a launch, how it ended, what a
  park asks and who answered are each in a record some reader already acts
  on. A second store of the same facts would be one more thing to keep in
  step, and the first to drift.
- **The readers already act on records.** The dispatcher's tick starts a
  pick-up from an assignment, arms a drive from a label, re-arms one from an
  answer; the driver obeys a mailbox directive. A request that is one of
  those records reaches its reader at its next run with no new path to it.
- **A conversation is not a request.** A person who talks a piece of work
  over with the [operator](../../GLOSSARY.md) in the
  [dispatch dashboard](../../GLOSSARY.md)
  ([design/dispatch-dashboard.md § The operator chat](../../design/dispatch-dashboard.md#the-operator-chat))
  comes back to it later, and the context they left is in no record. What
  they decide reaches the line as one of the records above, written as
  them.

## Decision

The [managed mode amendment](#2026-12-16--requests-in-managed-mode-v13)
adds a place a request can live. Addresses remain derived.

An address is derived from the records its station leaves, never declared:
the station is one of a closed list in code, the repository and the key name
the piece of work, and nothing registers an address or keeps one. An address
nobody holds is still valid, and answers with its last outcome or with the
fact that nothing was recorded under it.

Asking an address reads those records and writes nothing. Telling one
writes one record of a kind the line already reads (a tracker assignment, a
dispatch label, an `answer` comment, a mailbox directive), through the
writer of the component that owns that record, and its reader acts on it at
its next run. No resident agent holds an address, and no daemon, queue or
inbox holds a request.

The one thing Jig keeps beside those records is a person's conversation
with the operator in the dashboard: an `operator-conversation` record, one file per
thread, readable by its owner alone (mode `0600`), on the one machine the
person chats on, registered on the machine medium with the dashboard as its
owner. No station and
not `ask` reads it, and the dashboard shows it apart from the thread's records.
Nothing replays it as a request: the operator's next turn reads it as
context, and the operator only proposes. It holds what was said and the
commits made from the thread (each one's plan, its proof that a person was
present and the forge's answer), never the thread's facts, which are read
again from records at each read. A thread settles when its follow-up is
done or its work closes without a merge; `jig gc` removes the record 30
days after that or 90 days after its last turn, whichever comes first, and
the person deletes it whenever they choose. A request stays one of the
records above, on the forge, on the tracker or in the working tree's
mailbox.

## Alternatives considered

- **A resident agent per station.** Rejected: it answers only while it
  runs, so it has to be kept alive, compacted and replaced, and what it
  says is a summary of the records rather than the records.
- **A queue or an inbox that a daemon drains.** Rejected: a request must
  outlive its sender, so the queue is a durable store beside the records the
  readers already act on, and the daemon is the resident process
  [ADR-0013](ADR-0013-records-not-a-daemon.md) declines.
- **Addresses a repository declares.** Rejected: the list of stations is the
  line's, so an address means the same in every repository, and a declared
  one could name a station that leaves no records to answer from.
- **A chat with the operator that keeps nothing.** Rejected: a person who
  comes back to a thread loses the context they left, which no record
  holds.
- **The conversation kept as part of the thread.** Rejected: the thread is
  derived from records each reader checks under its own rule for whose
  record counts. An assistant's words among them would be a second store of
  the same facts that no reader checks, and text a station could take for a
  request.

## Consequences

### Benefits

- Any session on any machine can ask or tell, and one that ends loses
  nothing: what it knows it has just read.
- An interface that shows or steers the line reads one answer and writes
  through one command, with the same checks for every request.
- A request is checked by the reader that acts on it, under that reader's
  own rule for whose record counts, so asking or telling adds no authority.

### Costs

- An answer is as fresh as its records: another machine's launch is known
  only as far as its claims on the forge say, and a request waits for its
  reader's next run.
- Each answer reads the records again; the forge reads are conditional, so
  an unchanged pull request costs nothing against the forge's limit, but a
  changed one does.
- A conversation with the operator lives on the one machine that keeps it:
  another machine's dashboard does not show it, and it is gone 30 days after its
  thread settles or 90 days after its last turn, or sooner when its owner
  deletes it.

## When to reopen

Reopen this when a question about a station comes up often enough to name
that no record can answer, or when a request must reach a running session
sooner than its reader's next run. Then record what is missing as a record
its owner writes, rather than adding a holder.

## Extraction (decisions-become-checks)

The stations are a closed list in `plugin/shared/address.ts`, and `jig ask`
reads only through the exports of the components that own each record. That
`jig ask` writes no record is held by its tests, which run it against a
forge that answers reads only and find every forge call a read. That no
command keeps a store of addresses or requests, and that no station and not
`ask` reads an `operator-conversation` record, is review's to hold.

## Amendments

### 2026-12-29 · The hub takes the answer to a topic's ordinary question (v1.5)

Touches the [requests in managed mode](#2026-12-16--requests-in-managed-mode-v13).
Decided and not built yet: a person's answer to an ordinary question in a
[topic](../../GLOSSARY.md) will be a typed request that the hub owns, a new path
beside the ones this record allows
([ADR-0039](ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md)).
A person sends it, or the topic's leading session reports what that person typed.
An inbox message still answers nothing, and a chat with an agent is still no
request: the report is one, with its own checks. Every other path stays.

### 2026-12-22 · The hub takes the answer to a hosted agent's question (v1.4)

Touches the [requests in managed mode](#2026-12-16--requests-in-managed-mode-v13).
A hosted agent may end its attempt with a question. The person's answer to that
question is a typed request that the hub owns
([ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)).
An inbox message still answers nothing, and every other action keeps its path.

### 2026-12-16 · Requests in managed mode (v1.3)

A retry requested while a host is offline needs an answer after the
client disconnects. In [managed mode](../../GLOSSARY.md#managed-mode)
the [hosted hub](../../design/hosted-hub.md) may own a durable, typed
workflow request and its outcome. The dashboard, the installed
[`jig` command-line interface](../../design/hub-interfaces.md#the-local-cli-as-a-hub-client)
and private [Model Context Protocol](../../GLOSSARY.md#mcp-model-context-protocol) (MCP)
tools share one set of operations. The command can read work, submit
a request and watch progress from a saved cursor, with JSON output
for scripts. Installation grants no additional rights.

Bind the request to the authenticated caller, permitted scope, target,
expected revision and a key for safe retries. Recheck access before
returning a receipt, including the original identifier for a retry.
Reject reuse of that key for different content.
Check authority again before acting.

An inbox message addressed to work or an attempt supplies context only.
It cannot request a retry, authorize a write or answer a decision. A
person's operator conversation remains local. Their forge and tracker
actions keep the paths in
[ADR-0019](ADR-0019-the-dashboard-page-answers-as-the-person.md) and
[ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md).
Test duplicate delivery across clients, revocation after acceptance,
a resumed watch after revocation and a message containing the text of
a valid request.
