# Following work and asking about a report

**What problem this solves.** Someone reading an epic on a phone wants to
ask why a row changed and return to the answer after the agent has gone.
They also need to leave a note without starting paid work.

This proposal extends [the hub](control-plane.md) (retired plan item 49) and [plan item 42](plan.md) after scoped
activation ([#3844](https://github.com/jig-harness/jig/issues/3844)).
The [Relay study](prototypes/relay-dashboard/README.md) supplies the
navigation context. The [orchestration notebook](../GLOSSARY.md) remains
host-local. No transcripts are imported. The operation names below describe
proposed capabilities alongside the [extension catalog](hub-protocol/catalog-effects-and-extensions.md).

## Decided on 2026-12-29

The maintainer decided changes to this proposal, with
[ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md)
and [the design of topics](topics-and-decisions.md). Of these only the last is
built: an agent asks its question in a topic, and a person answers it in the
Inbox. Where the text below says otherwise, all of them hold:

- **The orchestration notebook no longer stays on its machine.** Its content
  will live in a [topic](../GLOSSARY.md) on the Hub, private until its owner
  shares it. Until topics are built the notebook stays host-local. Transcripts
  and old notebooks are still not imported.
- **Reports may run scripts,** in a [sealed frame](../GLOSSARY.md), also on a Hub
  with one host name. A second host name is safer and optional. The rules that
  refuse scripts and ask for a separate origin under
  [Read a living report](#read-a-living-report) go. Forms, outside material and
  session tokens stay out.
- **A shared entry needs access to the topic,** and each source still guards its
  own facts. An entry may link to an issue that a member cannot read, and that
  member then learns nothing about it.
- **A question with options is asked in a topic,** and `inbox.post` keeps only
  messages, as [Leave a note or request a
  decision](#leave-a-note-or-request-a-decision) says. This comes from the
  [design of topics](topics-and-decisions.md#four-things).

Not settled yet:

- **Who sees an epic's topic.** Below, an epic's shared notebook opens by default
  for authorized participants, while a topic is private until its owner shares
  it. Recommended: the rule for topics holds for an epic's topic too. This is due
  before an epic gets a topic.
- **How a person picks a row in a report.** Below, each row has a frame of its
  own. The design of topics shows the whole page in one sealed frame and accepts
  nothing from inside. This is due with the shelf.

## How it works

### Where a conversation lives

Pin **The Line** as a live view filtered by the signed-in person's grants.
Show **Private** with a personal notebook and conversations. Open an epic's
shared notebook by default for authorized participants on first participation.
Respect a subsequent archive. The Hub creates it transactionally under a
unique installation, tracker connection and immutable epic ID. A rename
keeps the same link. A move across trust boundaries suspends access pending
verified mapping. No membership or context carries over by title.

The Hub owns these operations for Relay, the command line and authorized
private [Model Context Protocol (MCP)](../GLOSSARY.md) clients.

| Proposed operation | Durable behavior |
| --- | --- |
| Open, list, replay | Resolve current actor, space, audience, work and source grants before filtering, counting, ordering and paging. Return opaque entry IDs and a scoped resume cursor. Reset a stale cursor to an authorized view. |
| Append | Store actor, audience, subject, kind, plain text, source references, server time and internal order in one transaction. A request key scoped to actor and notebook returns the original receipt on identical retry after authorization. Reject changed content under that key. |
| Update my view | Compare the expected personal revision and store read position, explicit unread exceptions, bookmarks, last visible anchor and open, archived or hidden state per account and notebook. A stale write reloads the view. |
| Delete | Removing a shared notebook from my view clears my shortcuts and hides it until reopened. A private owner can delete a thread, immediately deny replay, cancel pending questions and purge content and indexes under retention policy. Retire shared content only through authorized retention. Keep canonical work, required audit and minimal duplicate suppression records. |

Apply [effective policy](post-hub-policy.md) on every read, subscription
delivery, search, notification, retry and direct link. Restrict a private
thread to its owner. A shared entry requires continuing access to every
source it reveals. Omit inaccessible entries and derived previews before
producing any visible metadata. Use the same response for absent and hidden
objects. Partition temporary state by installation, account and grant
revision. On revocation or account change close feeds, discard pending
responses and clear local previews, history state and cached content.
Authenticated responses forbid shared caching.

### Leave a note or request a decision

A scoped agent can post progress as a message against its own issue, pull
request or attempt through a host broker. The broker binds identity and
target from the active grant. The person can reply or send unsolicited
steering. Use the catalog's `inbox.post` and `inbox.list` for this bounded
advisory text, which asks nothing. Store a durable delivery reference with
the entry and retry by key. Keep private conversations out of the shared
inbox.

A question goes to a [topic](topics-and-decisions.md) with `jig decision
ask`: its labeled options, the recommendation with its reasons, its evidence
and what each answer leads to. `inbox.post` refuses it. A person answers on
the question's card in the Inbox, or writes to the agent there in their own
words.

Show **queued** while no eligible session has acknowledged the message.
Posting never wakes a worker. At the next eligible resume, check recipients
and grants again, present the content as untrusted data and record **picked
up** once per message and attempt through a new acknowledgment operation.
Listing alone cannot acknowledge. An expired target stays undelivered with
a reason. A separately verified work receipt may link a **resulting action**.
Only the [request mechanism](../docs/adr/ADR-0014-addresses-are-derived-and-requests-are-records.md) can answer a parked decision.
Link the person to the current authorized choice and show its receipt
separately. No recommendation, message, receipt of reading or model output
supplies approval.

### Read a living report

An authorized publisher submits bounded HTML, a manifest of unique stable
row IDs, evidence revisions, generation time and the expected previous
revision. Validate ownership, audience and source grants, sanitize inert
markup and verify every anchor before committing the immutable revision
and updating the latest pointer together. Reject duplicate IDs, scripts,
forms, active links, external assets and unbounded documents. A stale
publisher must reload. Record refresh attempts separately. On failure
keep the last success, its time and source freshness visible across reload.

A stable report link resolves the latest authorized success. Selecting a
row captures report ID, revision, row ID and evidence references in the
parent application. Preserve row and scroll offset across reorder. Keep a
reader on the old revision while a question is open. If a row disappears,
offer the original authorized revision or explain unavailability without
substituting another row. Never recycle IDs. Verify every historical read,
embed, download and citation against current viewer and source grants.

Render on a separate credential-free origin in a sandboxed frame with
scripts, same-origin privileges, navigation and downloads disabled. Deny
network loads with a restrictive content security policy. The parent
owns the scrolling list and row controls from the manifest. Supply each
row as an inert fragment in its own bounded frame, keyed by revision
and row. Restore position using the parent list without reading frame
contents. Provide authorized inert downloads. Never pass session tokens into report content.

### Ask this notebook

1. On a phone, choose a row, report or turn. Show the audience, selected
   evidence, [eligible route](post-hub-providers.md), model, payer, limits
   and any reason Ask is unavailable. Offer **Leave a note** separately.
   Only a person's explicit **Ask** submits a paid request. With no eligible
   host, explain the hold and require a fresh submission when available.
2. Persist the question and one job keyed by the request, bound to actor,
   audience revision, authorized input revisions, destination, policy,
   route and limits. Validate shared inputs for the whole audience before
   storing shared text. Never include a private conversation in a shared
   job. Deduplicate retries through the same admission and billing record.
3. Reuse managed launch, lease and reservation controls
   ([#3559](https://github.com/jig-harness/jig/issues/3559),
   [#3560](https://github.com/jig-harness/jig/issues/3560)).
   Negotiate a read-only question capability before offering work.
   Immediately before dispatch recheck source, audience, destination,
   grants and charge authority. An isolated host rebuilds bounded context
   from permitted turns and immutable evidence. Mark missing evidence
   unavailable without its contents. Treat all input as data. Give the
   worker only snapshot reads and the approved model route. Exclude shell,
   repository writes, inbox, approval, dispatch and other credentials.
   Bind the answer to every supplied dependency, including uncited inputs
   and the transitive sources of earlier turns. At the worker immediately
   before each model call, recheck access for the entire audience against
   that set and revalidate destination and payer. Hold on any uncertainty.
   No model runs in the Hub.
4. Record pending, running and terminal status with usage and a receipt.
   Enforce time, token and cost limits at the runner. On cancellation,
   timeout or interruption stop further calls, reconcile any uncertain
   charge before releasing capacity and never relaunch blindly. Check the
   same permissions across the complete set for the whole audience before
   delivery and on every replay. Test revoking an uncited source after
   publication and denying the next read. Withhold output on revocation
   or audience change. Validate citations against the snapshot, render
   as untrusted text and retain source links and generation time.
5. Reopen the last question and its status after restart. A follow-up
   is a new explicit request with fresh checks, including access to the
   sources behind prior answers. Offer a private restart when evidence
   cannot safely be shared. No resident agent remains.

### Notifications and integrations

Slack notices and the Socket Mode bridge follow the features for teams
([teams](https://github.com/jig-harness/jig/issues/3586) and
[messaging](https://github.com/jig-harness/jig/issues/3588)), not cutover.
A notification sends only audience-safe status and an access-checked link.
An actionable reply uses [the chat bridge](../docs/adr/ADR-0022-a-chat-bridge-turns-a-click-into-one-request.md)
with verified actor, current subject and one recorded request.

Independently, [#3588](https://github.com/jig-harness/jig/issues/3588)
adds signed outbound workflow events and delivery callbacks through
`outbound.webhook.deliver` and `outbound.webhook.callback`. The Hub can
deliver while dispatchers are offline. Use approved destinations, scoped
payloads, event IDs, bounded governed retries and operator-visible failure.
Recheck destination policy before retry. Reject replayed or invalid
callbacks and prevent a delivery acknowledgment from changing work.

## Build order

Ship behind separate capabilities after activation. Add storage before
writers. Older clients omit unsupported actions. On rollback stop admission,
settle running calls and keep revisions readable by a compatible service.

1. [#3845](https://github.com/jig-harness/jig/issues/3845) races epic creation,
   retries posts, restarts offline and verifies independent personal controls
   and private search isolation with separate accounts.
2. [#3846](https://github.com/jig-harness/jig/issues/3846) reorders and removes
   rows, fails refresh, revokes evidence and tests hostile markup and network
   leakage through every rendering route.
3. [#3847](https://github.com/jig-harness/jig/issues/3847) can start with an
   anchored fixture. Prove one charge under duplicate delivery, interrupted
   launch, cancellation and limit exhaustion. Deny forbidden tools and
   withhold an answer on mid-flight revocation.
4. [#3848](https://github.com/jig-harness/jig/issues/3848) runs the full mobile
   journey with real revision changes, reload, unavailable host, payer
   restriction and account switch. Verify that only Ask launches work.
5. Qualify external delivery independently by replaying duplicate callbacks,
   rotating destination credentials and withdrawing audience access offline.

## Left out

General report editing, autonomous action and importing personal session
history would widen the authority required to answer a question.
