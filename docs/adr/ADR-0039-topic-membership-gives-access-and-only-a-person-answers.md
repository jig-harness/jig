---
title: "ADR-0039: Topic membership gives access, and only a person answers"
type: adr
status: approved
description: "On the hosted hub, membership of a topic is a second source of access beside repository rights and enough to sign in; the person asked and the topic's owner answer its questions, the hub decides which questions are protected, and an agent may only report what a person typed"
lifecycle: permanent
version: "1.0"
last_updated: 2026-12-31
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

The question-kind classifier and its four ordinary kinds (`scope`,
`next-item`, `design`, `naming`) are on `main` (#5666), and schema 14's
storage tables, readers and Hub-local random person numbers (#5702) are in
place. A session with a token for an agent creates a topic and asks questions in
it (#5712), and the hub takes a person's answer to one (#5713). Sharing and
tasks are not built; this record says what their code has to hold.

## Context

Agents ask people for many decisions that belong to no repository. A
[topic](../../GLOSSARY.md) is the proposed place for them on the
[hub](../../GLOSSARY.md#hub): a line of work with an owner, an audience, questions
and tasks. The [design](../../design/topics-and-decisions.md) says how it works,
and its [schema chapter](../../design/topics-and-decisions-schema.md) how it is
stored. These rules in force stand in its way:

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
  reaches their topics and nothing else. A person whom the administrator revoked
  stays refused, as
  [ADR-0016 v1.21](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-24--company-sign-in-through-oidc-comes-first-on-the-private-network-v121)
  says.
- **A topic is private until its owner shares it** with named people, each with
  one role:

| Role | Sees | May |
| --- | --- | --- |
| *Asked* | Only the questions and tasks addressed to them, with the evidence those cite | Answer those and comment on them |
| *Member* | The brief, all decisions and tasks, and the topic's shelf items | The same, and comment on everything |
| *May lead* | The same, and the journal | Also let their own session lead |
| *Owner* | Everything | Answer every question, share, end the topic |

The journal is the owner's alone until they share it. Giving somebody *May lead*
is how they share it.

- **"Absent" and "hidden" give the same reply.** The check runs before anything
  is counted, sorted or paged.
- **A topic adds no repository right.** A link in it to an issue or pull request
  shows nothing to somebody who may not read that repository. What the hub reads
  from a repository follows the reader's rights there, also in the evidence that
  a question cites. What a page itself says is another matter, and part of it is
  [open](#before-sharing-is-built).
- **What this does not cover:** whoever runs the hub's machine can read its
  database. Jig says so at the start. And the hub's running numbers move with
  every write, so somebody who watches them can tell that something was written,
  never where, by whom or what.

### Which tokens reach a topic

- **A person issues, in the dashboard, a token that lets an agent create
  topics.** It uses only the topics it created and those the person named for
  it. Every other private topic stays closed to it. A program can get a token
  too, for topics that the person names. The design also limits such a token to
  operations that the person names. The token's terms do not hold that limit
  yet. It is [open](#other-points), and due before a program gets a token for a
  topic. Each request also tests that the token is live and that its person still
  has access to the topic.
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
  [protected](../../GLOSSARY.md#ordinary-and-protected-questions).** It holds
  the list of kinds that may be ordinary, and the agent's kind only picks from
  it. A question is protected when its kind is not on that list, when its act is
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

The [leading session](../../GLOSSARY.md) may
[report](../../GLOSSARY.md#reported-answer) what a person typed in its chat,
under [the design's
conditions](../../design/topics-and-decisions.md#reported-answers). In short:

1. The question is ordinary.
2. The session belongs to the person asked or to the topic's owner. What one
   person types never counts as another's answer. A run that the hub or a
   [dispatcher](../../GLOSSARY.md) started never reports, and neither does a
   program's token.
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
hub tells them apart by what it wrote down itself:

1. **The kind of credential.** A run that the hub or a dispatcher started has no
   person's token of its own, so a report with its credential is refused first.
2. **The token's own mark.** The person says, when issuing a token, whether it is
   for an agent they talk to or for a program. Without an answer it counts as a
   program's. The hub keeps the mark with the token. Only the person's own
   signed-in session sets it, a refresh keeps it and never adds it, and a token
   that an administrator made never has it. Without the mark a token can neither
   take the lead nor report. So it cannot ask questions either, because only the
   leading session asks.
3. **The lead.** The report carries the key that the hub gave to the session
   when it took the lead. The hub checks that the key is that of the current
   [term](../../GLOSSARY.md#leading-session), that the token's person is the one
   who holds the term, and that the token may use this topic.

The right to create topics stays a right of its own and is not needed to lead a
topic that the person named. The maintainer ruled on that right on 2026-12-29.
The mark is the choice of this record.

A name, a label or a client type that the caller states counts for nothing. What
the hub cannot see is who holds a token. A person who gives an agent's token to
a program lets that program take the lead and report as that person's agent. The
form that issues such a token therefore has to say what it allows.

### The lead is a term

**The lead of a topic is a term with a key.** The number goes up with each
change of hands. The session that takes the lead gets the key, and every write
of the lead needs it. Each write checks the term, the role and the person's
access again. So an old session cannot write, even after it has read the new
number.

### What this changes in earlier decisions

Each of these has a dated entry that links back here.

| Document | What changes |
| --- | --- |
| [ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md#amendments) | Nothing for runs the hub started. A topic's question is another kind. |
| [ADR-0014](ADR-0014-addresses-are-derived-and-requests-are-records.md#amendments), [ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#amendments), [ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md#amendments) | A topic's ordinary question is a new path beside theirs. ADR-0016 also gains the second source of access. |
| [ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md#amendments) and [the chat design](../../design/chat.md#a-question-in-a-topic) | A linked Jig sign-in answers a topic's question without a login at the forge. |
| [Notebooks and reports](../../design/post-hub-experience.md#decided-on-2026-12-29) | The orchestration notebook no longer stays on its machine, and reports may run scripts in a [sealed frame](../../GLOSSARY.md#sealed-frame). |
| [Merging from the dashboard](../../design/merge-from-dashboard.md#decision-of-2026-12-29), [the Merge view](../../design/dispatch-dashboard.md#merge-on-the-hub) and [the dashboard on a phone](../../design/hub-mobile.md#one-number-on-the-icon) | On the hub, Merge will be a tab of the Inbox, and the icon will count everything that waits for the person. |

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
- **The right to create topics as the mark of an agent's token.** Not taken,
  although the form would have one choice less and the token one field less. It
  only guesses who is a program: a program that may create topics could also take
  the lead and report. And a session that is to lead one named topic would need
  the right to create topics, a colleague with *May lead* included. A person who
  gives an agent's token to a program lets it report either way.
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

- The form for a token has one more choice, and the token one more field. A
  person who overlooks the choice gets an agent that cannot lead, ask or report.
  They have to issue a new token and name older topics again.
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

### Before sharing is built

**Sharing is not built before each of these points is settled.** The point on
notices can already touch the first release, through an owner who can read no
repository any more, and is settled. The first storage and the first release do
not need the other points: there each topic has one owner and is private. The
recommendations are not decisions.

- **Whether an invited person is a second tenant.**
  [ADR-0016 v1.14](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-21--one-persons-several-github-owners-are-one-hubs-scope-v114)
  keeps a hub for several people out of scope, and sharing brings a second
  person. Recommended: a person invited to a topic is a guest of its owner and no
  second tenant. A hub for unrelated organizations stays out of scope.
- **What a device keeps of a topic.** The dashboard keeps its last list on the
  device, and
  [the rule for clearing it](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-21--the-dashboard-keeps-its-last-list-on-the-device-v115)
  does not cover the end of a membership. A private question could stay on the
  device of somebody who was removed. Recommended: a device keeps nothing of a
  topic that belongs to somebody else. The price: such a question appears only
  once the hub has answered. Clearing the list when a membership ends is weaker,
  because a device that is offline does not hear of it.
- **Who shows a page to somebody who is only asked.** What a page says is for the
  owner to share. When they share a topic, the preview and its warning cover
  that. But somebody who is only *Asked* sees the pages that their questions cite,
  and the leading agent chooses what it cites. So an agent could show a person a
  page without any act of the owner, also one that repeats something from a
  repository which that person may not read. Recommended: when a question cites a
  page that the person asked could not see before, the owner confirms once, with
  the page in view, before the question is sent.
- **Notices for somebody who has only topics.** A device keeps its subscription
  while its person's access stands and they can read a repository or belong to a
  topic, in whatever role. It ends when both are gone, and at once when the
  administrator revokes the person, whatever topics there are. When the hub cannot read who belongs to a topic, it sends nothing and
  deletes nothing. A topic gives no notice about a repository: each of those
  still needs the right to that repository when it is sent
  ([when a device's notices end](../../design/hub-mobile.md#when-a-devices-notices-end)).
  Whoever the hub gives no terms at all cannot open Jig today, so their devices
  end too. When membership alone lets somebody sign in, this rule moves with it.
- **How an owner names somebody whom the hub has never seen,** and how the hub
  knows that person again at sign-in.
- **Two points that this record answers, but on which the maintainer has not
  ruled.** A revoked person stays refused although they are a member of a topic:
  that is the rule in force. And *May lead* shares the journal: that is how this
  record reads the design, which says both that the journal is the owner's
  unless they share it and that this role sees it.

### Other points

- **How a program's token is limited to operations that the person names.** The
  design has this limit, and the token's terms do not hold it yet. It is due
  before a program gets a token for a topic.
- **Which kinds of question may be ordinary.** On `main` since #5666: four
  kinds may be ordinary (`scope`, `next-item`, `design`, `naming`) in
  `packages/hub/src/topics/questions.ts` (closed topic shapes in
  `packages/protocol/src/topics.ts`). Any other or unknown kind, any non-Decide
  act, or any irreversible or unstated option is protected.
- **How Jig proves that no agent reaches a browser,** and what the passkey step
  looks like.
- **Which agent programs can hand typed messages to Jig** before the agent reads
  them.
- **How a chat account is linked to a Jig sign-in, and who sends a topic's chat
  message.** Both are named in
  [ADR-0022](ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md#amendments).
- **How the permanent log names a person without their name.** Settled in #5702:
  topic tables and the permanent recovery log hold a Hub-local `person:<32-hex>`
  number of 128 random bits (and `session:<32-hex>` for session columns), bound
  directly and only in erasable `recovery_evidence` (`topic-person:<num>`,
  revision 1) outside `recovery_entry` with zero binding rows in the permanent
  log
  ([schema chapter](../../design/topics-and-decisions-schema.md#tables-records-or-files),
  [hub storage](../../design/hub-storage/README.md#topic-person-numbers)).
- **Who sees an epic's topic, and how a person picks a row in a report.** Both are
  named in
  [the notebooks design](../../design/post-hub-experience.md#decided-on-2026-12-29).
- **Sharing with a team.** A hub team has no list of members, so sharing is with
  named people for now.

## Extraction (decisions-become-checks)

Not checkable by a pattern, and the repository has no decision-rules catalog.
The design lists [what must hold](../../design/topics-and-decisions.md#what-must-hold)
and the test for each line. Those tests are written with the parts they cover.
For the rule on reports, a test tries every kind of credential, with and without
the mark for an agent, and with a current, an old and no key.
