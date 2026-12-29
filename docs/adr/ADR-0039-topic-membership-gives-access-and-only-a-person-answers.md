---
title: "ADR-0039: Topic membership gives access, and only a person answers"
type: adr
status: approved
description: "On the hosted hub, membership of a topic is a second source of access beside repository rights and enough to sign in; the person asked and the topic's owner answer its questions, the hub decides which questions are protected, and an agent may only report what a person typed"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-29
owner: maintainers
decision_date: 2026-12-29
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0003-a-person-merges.md
  - docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md
  - docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md
  - docs/adr/ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md
tags: [adr, hub, topics, access, answers, security]
---

# ADR-0039: Topic membership gives access, and only a person answers

**Status:** Approved · **Date:** 2026-12-29 · **Deciders:** Jig's maintainers

Nothing in this record is built yet. It says what the code has to hold once
topics are built.

## Context

Agents ask people for many decisions that belong to no repository. A
[topic](../../GLOSSARY.md) is the proposed place for them on the
[hub](../../GLOSSARY.md): a line of work with an owner, an audience, questions
and tasks. The [design](../../design/topics-and-decisions.md) says how it works.
Four rules in force stand in its way:

- **Access is per repository.** The hub refuses a person who may read none, and
  it cannot say "these three people".
- **An answer is final.** Under
  [ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)
  the first answer to an agent's question counts and cannot be changed.
- **The hub takes one kind of answer only,** the one of ADR-0036, and only while
  the agents' hosts are proven unable to reach the dashboard. Agents that lead a
  topic run on people's own machines, where that proof is missing.
- **People answer in the agent's chat.** Refusing that makes them answer twice.
  Accepting it lets an agent say what a person decided.

## Decision

### Who may see a topic

- **Topic membership is a second source of access** beside repository rights,
  **and enough to sign in.** A person without any repository gets a session that
  reaches their topics and nothing else.
- **A topic is private until its owner shares it** with named people, each with
  one role:

| Role | Sees | May |
| --- | --- | --- |
| *Asked* | The questions and tasks addressed to them, with the evidence those cite | Answer those and comment on them |
| *Member* | The brief, all decisions and tasks, and the topic's shelf items | The same, and comment on everything |
| *May lead* | The same, and the journal | Also let their own session lead |
| *Owner* | Everything | Answer every question, share, end the topic |

- **"Absent" and "hidden" give the same reply.** The check runs before anything
  is counted, sorted or paged.
- **A topic adds no repository right.** A link in it to an issue or pull request
  shows nothing to somebody who may not read that repository.
- **What this does not cover:** whoever runs the hub's machine can read its
  database. Jig says so at the start.

### Which tokens reach a topic

- **A person issues, in the dashboard, a token that lets an agent create
  topics.** It uses only the topics it created and those the person named for
  it. Every other private topic stays closed to it.
- **A token that an administrator made for somebody never reaches a topic.**
- **No token can answer, share, change an audience or hand over the lead.**

### Who may answer

- **The person asked and the topic's owner, nobody else.** The same holds for
  changing an answer. A question about a repository's work also needs the right
  to decide on that repository.
- **An answer can be changed.** A change adds a new answer, keeps the old one
  and names the one it changes, so a late press cannot overwrite a newer answer.
  It undoes nothing by itself.
- **An agent never answers.** There is no operation for it. An attempt is
  refused and stands in the question's history.

### Which questions are protected

- **The hub, not the agent, decides whether a question is
  [protected](../../GLOSSARY.md).** It holds the list of kinds that may be
  ordinary, and the agent's kind only picks from it. A question is protected
  when its kind is not on that list, when its act is
  [`Authorize`](../../plugin/protocol/needs-and-answers.md), or when an option
  does not say that it can be undone.
- **An ordinary answer is never an authorization.** It gives the agent no right
  it did not have. Every merge, release, payment and access change keeps its own
  gate.
- **That is why an ordinary choice is safe where an agent can reach the
  dashboard.** An agent that drives the person's browser could press a button
  there. It would gain a choice that can be undone and that the person can
  change, and no right. So these answers do not need the proof about hosts that
  ADR-0036 asks for.
- **The first release takes no answer** for merges, releases, spending, access
  rights, any act `Authorize` or an option that cannot be undone. The card shows
  the question and says where to do it.
- **What has to be shown before that changes.** Either Jig proves that no agent
  reaches that browser, and then the person's own signed-in click counts. Or the
  person confirms the exact text with a
  [passkey](../../GLOSSARY.md).

### What an agent may report

The [leading session](../../GLOSSARY.md) may [report](../../GLOSSARY.md) what a
person typed in its chat, under the design's
[six conditions](../../design/topics-and-decisions.md#reported-answers). In
short:

1. The question is ordinary.
2. The session belongs to the person asked or to the topic's owner. A run that
   the hub or a [dispatcher](../../GLOSSARY.md) started never reports, and
   neither does a program's token.
3. The report quotes the person's message, or names the option they pressed in
   the agent's own dialog. Only that person and the owner see the whole message.
4. Where the agent program can hand typed messages to Jig before the agent reads
   them, Jig keeps the message itself and the report points at it.
5. The report names one option for each question. Where the message does not say
   which, Jig asks the person.
6. The card says that an agent reported it. The person is told and can change it
   at once.

A reported answer is recorded as the person's, with the session that reported
it. The conditions prevent mistakes. They prove nothing against a hostile agent
on the same machine, which is why only an ordinary answer can be reported.

### How the hub tells who reports

A leading session and a program both call with a token of the same person. The
hub tells them apart by three things that it wrote down itself:

1. **The kind of credential.** A run that the hub or a dispatcher started has no
   person's token of its own, so a report with its credential is refused first.
2. **The token's own terms.** The right to create topics marks a token for an
   agent's session. The person gives it when they issue the token, and the
   hub keeps it with the token. No later step adds it, and a refresh only
   carries it on. A program's token names topics and operations and never has
   this right. Without the right, a token can neither take the lead nor report.
3. **The lead.** The report carries the key that the hub gave to the session
   when it took the lead. The hub checks that the key is that of the current
   term, and that the token's person is the one who holds the term.

A name, a label or a client type that the caller states counts for nothing. What
the hub cannot see is who holds a token. A person who gives an agent's token to
a program lets that program take the lead and report as that person's agent. The
form that issues such a token therefore has to say what it allows.

### The lead is a term

**The lead of a topic is a [term](../../GLOSSARY.md) with a key.** The number
goes up with each change of hands. The session that takes the lead gets the key,
and every write of the lead needs it. Each write checks the term, the role and
the person's access again. So an old session cannot write, even after it has read
the new number.

### What this changes in earlier decisions

Each of these has a dated entry that links back here.

| Document | What changes |
| --- | --- |
| [ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md#amendments) | Nothing for runs the hub started. A topic's question is another kind. |
| [ADR-0014](ADR-0014-addresses-are-derived-and-requests-are-records.md#amendments), [ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#amendments), [ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md#amendments) | A topic's ordinary question is a new path beside theirs. ADR-0016 also gains the second source of access. |
| [ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md#amendments) and [the chat design](../../design/chat.md#a-question-in-a-topic) | A linked Jig sign-in answers a topic's question without a login at the forge. |
| [Notebooks and reports](../../design/post-hub-experience.md#decided-on-2026-12-29) | The orchestration notebook no longer stays on its machine, and reports may run scripts in a sealed frame. |
| [Merging from the dashboard](../../design/merge-from-dashboard.md#decision-of-2026-12-29), [the Merge view](../../design/dispatch-dashboard.md#merge-on-the-hub) and [the dashboard on a phone](../../design/hub-mobile.md#one-number-on-the-icon) | On the hub, Merge is a tab of the Inbox, and the icon counts everything that waits for the person. |

## Alternatives considered

- **Repository rights alone.** Rejected: a question that belongs to no
  repository would have no audience, and a colleague could be asked one thing
  only by giving them a whole repository.
- **Every topic of the person for each of their tokens.** Rejected: nobody would
  have to name a topic, but one token would open all their private ones.
- **No reported answers.** Rejected: an agent could then misreport nothing, but
  a person would have to give every answer typed in a chat again in Jig.
- **An answer tool for agents, also one that always refuses.** Rejected: its
  presence invites the attempt.
- **The agent says whether its question is protected.** Rejected: one wrong word
  from an agent would turn a merge or a payment into a single press.
- **Protected answers from the first release.** Rejected: that needs new classes
  and a proof that no agent can press the button.
- **The proof of ADR-0036 for topics too.** Rejected: no topic could then be led
  from a machine on which the person also opens the dashboard.
- **The lead's key alone as the mark of a leading session.** Rejected: a
  program's token could take the lead of a topic named for it, and then report.
- **A client type that the caller states.** Rejected: any program can state it.
- **A lead that runs out by a timer.** Rejected: a sleeping laptop would lose
  its topic.

## Consequences

### Benefits

- A person can ask one colleague one thing without giving them a repository.
- An answer typed in a chat need not be given twice.
- A mistaken answer to an ordinary question can be changed, and its history
  stays.

### Costs

- Access has two sources, so every read has to check both, and a test has to
  show that no reply gives a private topic away.
- "Can be undone" stays the agent's claim. The hub cannot check it, and the card
  says whose claim it is.
- A hostile agent on the person's machine can report something false, or press a
  button in their browser. The person can change the answer, but work may have
  started on it.
- A person has to name older topics again for each token they issue separately.
- For protected questions a person still has to go elsewhere.

## What stays open

- **Which kinds of question may be ordinary.** The design does not name them. A
  kind that is not on the list is protected.
- **How Jig proves that no agent reaches a browser,** and what the passkey step
  looks like.
- **How an owner names somebody whom the hub has never seen,** and how the hub
  knows that person again at sign-in. This has to be settled before sharing is
  built.
- **Which agent programs can hand typed messages to Jig** before the agent reads
  them.
- **How a chat account is linked to a Jig sign-in, and who sends a topic's chat
  message.** Both are named in
  [ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md#amendments).
- **Sharing with a team.** A hub team has no list of members, so sharing is with
  named people for now.

## Extraction (decisions-become-checks)

Not checkable by a pattern, and the repository has no decision-rules catalog.
The design lists [what must hold](../../design/topics-and-decisions.md#what-must-hold)
and the test for each line. Those tests are written with the parts they cover.
For the rule on reports, a test tries every kind of credential, with and without
the right to create topics, and with a current, an old and no key.
