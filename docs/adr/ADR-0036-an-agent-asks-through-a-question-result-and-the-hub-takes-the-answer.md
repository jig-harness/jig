---
title: "ADR-0036: An agent asks through a question result, and the hub takes the answer"
type: adr
status: amended
description: "An agent of the hosted hub asks a person by ending its attempt with a third kind of result, question; the hub holds the work, takes the person's answer itself instead of reading a forge comment, and hands it to the next attempt"
lifecycle: permanent
version: "1.2"
last_updated: 2026-12-29
owner: maintainers
decision_date: 2026-12-22
supersedes: ~
superseded_by: ~
related:
  - docs/adr/ADR-0010-parking-is-reserved-for-registry-classes.md
  - docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md
  - docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md
  - docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md
  - docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md
  - docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md
tags: [adr, hub, answers, dashboard, protocol]
---

# ADR-0036: An agent asks through a question result, and the hub takes the answer

**Status:** Amended · **Date:** 2026-12-22 · **Deciders:** Jig's maintainers

## Context

An agent that works for the [hosted hub](../../design/hosted-hub.md) can end
its attempt in two ways: it proposes a change, or it declines with a code and a
few words. It cannot ask. When a person has to choose, the agent can only
decline. The hub then records a failed attempt without those words, so the
question reaches nobody.

The parts around the gap exist. `parked-decision/v1` is a checked
[record](../../plugin/protocol/needs-and-answers.md#the-decision-record) of a
question, its options, their costs and a recommendation. The dashboard's Inbox
can draw one. Its answer, however, goes to the forge as a comment that the
person's browser writes with their own token
([ADR-0019](ADR-0019-the-dashboard-page-answers-as-the-person.md)). The hub
does not take that comment as an answer.

## Decision

- **A question is a third kind of result.** Beside a proposal and a decline, an
  agent may return `question` with one `parked-decision/v1` record of at most
  8192 bytes, checked strictly. The attempt then ends. No process, slot or lease
  waits for the person.
- **Asking costs no try.** The hub keeps the record, does not count the attempt
  as failed, and holds the work for an answer.
- **The answer goes to the hub, not into a forge comment.** The person picks an
  option in the dashboard, with a note if they want one. The answer names the
  work, the [occurrence](../../GLOSSARY.md) of the question and the digest of
  what the person read. The hub refuses an answer to an earlier question. The
  first answer counts: a later one with another choice is refused, and only the
  same request sent again returns the same receipt.
- **Only a person who may already decide on that repository's work can answer.**
  This adds no right. The hub records who answered.
- **An answer lifts only the question's own hold.** A hold or stop that a person
  placed stays. When the chosen option's `next` is `hold` or `person`, the work
  stays held in that person's name until a person releases it, as the record's
  contract says.
- **A closed issue ends the question, and so does a change that the hub reads**,
  such as a new title or blocker. Its workflow state, assignee, labels and priority
  may move. The hub does not read an issue's description, so an edit there leaves
  the question open. The person still answers exactly the text they saw, and the
  next attempt reads the description as it is then.
- **The next attempt gets the question, the chosen option and the note** as the
  person's decision within its order. The choice never widens what the attempt
  may do. The agent's own text stays data: the hub and the dashboard show it and
  never follow it.
- **At most two questions in a row for one issue.** After that the item is
  handed to a person like any other the line could not finish.
- **Both sides must know the message.** An agent is told that it may ask only
  when its host and the hub both say they support questions.
- **The operator enables new questions.** The Hub requires `"agentQuestions": true`
  for new questions, and still takes answers to waiting questions while the
  isolation proof holds.
- **Only a host whose agents cannot reach the dashboard carries questions.**
  Otherwise an agent could answer itself. The proof is the one that publishing
  from the dashboard already needs, not a second one: the hub's configuration
  names the host, and every other active dispatcher host, as verified
  (`dashboardApprovalHosts`). Without it the host is not told that its agents
  may ask. A question that arrives anyway is an ordinary failed attempt, and the
  hub keeps its words. The hub checks again when a person answers.
- **The follow-up of a merge asks the same way.** What the options lead to
  applies to it as to an issue: `hold` or `person` starts no further follow-up
  until a person releases the hold, and the work's row says that the person
  chose to wait or takes the next step. Any other option hands the choice to
  the next follow-up. The merge is final, so nothing that happens to its issue
  ends the question. A follow-up asks twice at most in all, and an answer stays
  in force through its later failed tries, because each of its tries does the
  same work again.
- **Review rounds follow later.**

[ADR-0010](ADR-0010-parking-is-reserved-for-registry-classes.md) still says
which decisions a run may stop for.

### What this changes in earlier decisions

Three records keep a person's answer off the hub:
[ADR-0014](ADR-0014-addresses-are-derived-and-requests-are-records.md) (v1.3),
[ADR-0016](ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md) (v1.10 and
v1.11) and [ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md). This
record makes one exception to them, noted in each: the answer to a question that
a hosted agent returned as the result of its attempt. An answer to a decision that a
[drive](../../GLOSSARY.md) parked on a pull request keeps the path of ADR-0019.
The hub still writes nothing to the forge or the tracker as the person.

## Alternatives considered

- **The answer as a forge comment, as ADR-0019 has it.** Rejected: it needs the
  person's forge token in the browser, a phone's included, and a second path for
  work that lives in another tracker. The hub would learn of the answer only by
  reading the comment later, so it could not refuse an outdated or a second
  answer when the person sends it.
- **An agent that waits for the answer.** Rejected: it would keep a slot and a
  lease for hours, and a restart would lose the question.
- **A decline with better words.** Rejected as the way to ask: a decline has no
  options to choose from and spends a try. Its words are still worth keeping
  and showing.

## Consequences

### Benefits

- A person answers from any device that is signed in to the dashboard, without a
  forge token, and in the same way for every tracker.
- One place decides whether an answer still fits its question.

### Costs

- The answer is not on the issue, so a reader there does not see it. The hub can
  add a comment for the record later; that comment would answer nothing.
- Answers need the hub: while it is down, nobody can give one.
- There are two ways to answer until drives ask through the hub too.
- The dashboard session shows who is signed in, not that a person is at the
  device.

## Implementation

The contract and the hub come first, then the harness and the host, then the
dashboard's card, which sends to the hub.
[#3990](https://github.com/jig-harness/jig/issues/3990) tracks the parts.

## Extraction (decisions-become-checks)

Not checkable by a pattern, and the repository has no decision-rules catalog.
Tests hold the rules as the parts are built: the size and shape of the record,
an answer to an earlier question, a repeated answer, a host that is not
verified, is no longer verified or is verified only for another host, a person without the right,
a hold that a person placed, the limit of two, an attempt that asked and costs
no try, and a host or hub that does not know the message.

## Amendments

### 2026-12-29 · A question in a topic is another kind (v1.2)

Nothing changes for runs that the hub started: they ask, wait and are answered as
the Decision says, and they cannot write to a [topic](../../GLOSSARY.md). A
question that an agent asks in a topic will be another kind, with rules of its
own ([ADR-0039](ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md)).
It is decided and not built yet.

| | A question of this record | A question in a topic |
| --- | --- | --- |
| Asked by | A run that the hub started, as its result | The session that leads the topic |
| Answered by | A person who may decide on that repository's work | The person asked or the topic's owner. One about a repository's work also needs the right to decide there. |
| A second answer | Refused | Refused, unless it names the answer it changes. The old one stays in the history. |
| An answer from the agent's chat | None | An ordinary one can be reported by the leading session |
| Proof that agents cannot reach the dashboard | Required | Not required for an ordinary question. A protected one is not answered in the first release. |
