---
title: "ADR-0023: Browser actions use the person's credential and a local unlock"
type: adr
status: amended
description: "The overview's acts are writes the person's browser makes as the person, on the path of ADR-0019, widened to the overview's acts, with a confirmation for each, no merge sent by a phone's browser, an optional unlock that keeps the stored token encrypted through WebAuthn's key-derivation extension, and a scoped exception to the outbound-call rule for what a browser cannot record on a host"
lifecycle: permanent
version: "1.4"
last_updated: 2026-12-29
owner: maintainers
decision_date: 2026-11-17
supersedes: ~
superseded_by: ~
tags: [adr, dashboard, security, phone, integrations]
---

# ADR-0023: Browser actions use the person's credential and a local unlock

**Status:** Approved · **Date:** 2026-11-17 · **Deciders:** Jig's maintainers through pull-request review

## Context

[ADR-0019](ADR-0019-the-dashboard-page-answers-as-the-person.md) ("The
dashboard's page answers a parked decision as the person") lets the
[dispatch dashboard](../../GLOSSARY.md)'s page post one kind of write: the
answer to a decision a drive (a pull request's review loop) parked for a
person. The page sends it from the person's
browser straight to the [forge](../../GLOSSARY.md) (the code host), with a
fine-grained token the person pastes into that browser and keeps in its
local storage. The host never receives the token or the request. Send works
on a phone as on a desktop, over HTTPS or from loopback.

The [overview design](../../design/priorities-and-overview.md) asks for more
acts on that path: answers to pickup and follow-up questions, release, hold,
re-arm (restart a drive) and assign, filing a prepared issue, approving a
[steward](../../GLOSSARY.md) proposal, and a merge. ADR-0019 already covers
answers that a [station](../../GLOSSARY.md) (a stage of the line, such as a
pickup, follow-up or recovery) reads from a comment. This record extends that
browser path to the remaining acts and to the new records they need. The dashboard's phone contract
([Phone scope and access](../../design/dispatch-dashboard.md#phone-scope-and-access))
allowed no phone write beyond that answer until a separate phone design
and proof of presence existed; this record and the overview design are
that design, and the section now says so. A phone is lost or lent more often than a desktop,
and a token kept in plain local storage is readable by anyone who opens the
browser.

Every call to an outside system must go through its
[governed transport](../../GLOSSARY.md)
([ADR-0021](ADR-0021-outbound-calls-are-governed.md)). That transport runs
on the host, and the page cannot write to the host, so some of its
obligations cannot be met from the browser as they are on the host.

## Decision

### What this keeps from ADR-0019

- **The path.** Each act is one write made from the person's browser,
  directly to the forge or the tracker, as the person, with their own
  token. The dashboard's server gains no write route and never receives the
  token, the request or the answer
  ([ADR-0013](ADR-0013-records-not-a-daemon.md)).
- **The token.** A fine-grained token, pasted once per browser, tested by
  asking the forge whom it signs in as, limited to the dashboard's
  repositories and the rights its acts need, with a short expiry, forgotten
  on request.
- **Where the page sends.** Only over HTTPS or from loopback. The phone
  reaches the host through the private-network HTTPS front; on the plain
  HTTP fallback it sends nothing and stays read-only.
- **The page's defences.** The strict content security policy that runs
  only the page's own script, and text from records rendered as data.
- **Trust.** Under a shared login, separating a pass's comments from the
  person's remains an accepted risk of the
  [pass trust boundary](../../GLOSSARY.md#pass-trust-boundary)
  ([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
  so an act is trusted exactly as `jig send` from the person's terminal is.
  A decision class whose answers need stronger proof (an
  [attested class](../../GLOSSARY.md)) keeps its existing requirements.
- **An answer sends only from a pick**, and is written by the module
  `jig send` writes it with.

### What this amends, and why

- **More acts.** The page may send the overview's acts in the order its
  design gives, not only a parked drive's answer, because each is one write
  of a kind the [line](../../GLOSSARY.md) (the dispatcher and the sessions
  it starts) already reads and checks. The File draft and the
  steward approval are the only new record kinds. No act marks an item or a
  step outside the code done: a follow-up checks the step's closing
  condition, or reads the person's answer, before it moves the item.
- **No merge on a phone.** A phone gets every other act. A merge cannot be
  undone and has no station on its far side to check it, so it stays on a
  desktop, behind its own confirmation, with a token that holds the right
  to merge.
- **The token's rights.** ADR-0019 limits
  the token to Issues and Pull requests. A desktop token that merges also
  needs the right to write the repository's contents; the settings panel
  names the rights each act needs and which of them the pasted token holds.
  A phone's token is created without the right to merge, so a lost phone,
  or a page that has been tampered with, cannot merge through the forge's
  API: the page's own refusal is not the only guard.
- **A confirmation for every act**, not only for a guarded pick. It shows
  the target, the act and exactly what will be sent, and a changed target
  invalidates it, because the wider acts change state that stations read.
- **The token at rest, under the unlock.** An optional local unlock uses
  WebAuthn (the browser standard for checking a person with the device's
  fingerprint, face or own unlock, [glossary](../../GLOSSARY.md)) and its key-derivation
  extension (the [PRF extension](../../GLOSSARY.md), which returns secret
  bytes bound to the credential). With the unlock on, the token is stored
  only encrypted, under a key derived from those bytes; a check of the
  person opens it into page memory for a session of 30 minutes by default
  and at most 4 hours, never extended by activity, and expiry, an explicit
  lock or closing the page drops it. The unlock is on for a phone and off
  for a desktop by default; both, and the session's length within that
  maximum, are settings. With it off, the token is kept as ADR-0019
  keeps it, in the browser's local storage, and the settings panel says it
  is not protected at rest. The page never falls back to that storage on
  its own: where the unlock is on and the browser or credential cannot
  return a usable key-derivation result, it says "Unlock unavailable", and
  only the person's turning the unlock off moves the token into plain
  storage. A real create, read and decrypt round trip is required before a
  token is stored under the unlock.
- **Linear after GitHub.** The content security policy adds the tracker's
  own API address when that tracker's acts ship.

### Outbound calls from the page

Each of [ADR-0021](ADR-0021-outbound-calls-are-governed.md)'s obligations
applies to a browser act, the answer Send ADR-0019 introduces
included, as follows:

1. **One door.** The page has one module per outside system, built from
   the shared library's parts that run in a browser (the failure classes,
   deadlines, paging), and no other page code sends to that system. The
   module builds each request's address from a fixed API origin for the
   system's configured profile (the forge's or tracker's API host, over
   HTTPS), never from a URL a record, a comment or a reference carries; it
   refuses any other scheme or host before it attaches the token, and
   follows no redirect (a redirect answer is `server-fault`). Partly met:
   see the exception below.
2. **Reuse before sending.** The reads that prepare a confirmation (the
   target's revision, a duplicate search) are made once and reused by the
   send. A write whose answer was lost is read back, never sent again
   blind. Met.
3. **Admit before sending.** The balance that admits an act is the one of
   the credential that sends it. The page reads the pasted token's own
   balance from the system's rate-limit answers (the headers of each answer,
   and the forge's free rate-limit read, per resource: core, search,
   GraphQL) and refuses an act while it is below the share the
   [tick](../../GLOSSARY.md) (one run of the dispatcher) keeps for drives
   and people (`load.forge_floor` for the forge). The host's
   [budget record](../../GLOSSARY.md), carried in the read feed, is a second
   check only when it names the same signed-in login and resource as the
   token; otherwise it is ignored, so another user's exhausted host
   credential never blocks a person. Each balance carries the time it was
   read and is used for at most five minutes; a stale or unreadable
   balance, or a feed that has disconnected since publishing it, makes acts
   unsendable until a fresh read. The page also obeys the system's own
   rate-limit answer: a refusal holds every send until the reset it names.
   Partly met: see the exception below.
4. **Bound what one call can cost.** Every call has a deadline; each act is
   one write (one per decision for a card of several), and every list read
   has a page size and a declared ceiling. Met.
5. **Record what it cost.** The page counts the requests each act made and
   shows them with its result. Partly met: see the exception below.
6. **Fail as a closed class.** Each answer is mapped to the
   [failure classes](../../GLOSSARY.md): no answer is `unreachable` with a
   mark that the request was sent, a limit refusal is `rate-limited` with
   its reset, and the forge's 401, 404, 422 and 5xx are `unauthorized`,
   `not-found`, `invalid` and `server-fault`. The message ADR-0019
   gives for each status is kept and names its class. Met.
7. **Say what the reader does without an answer.** An act with no answer
   says it may or may not have been sent and reads the target again before
   offering to resend. A read shows its last result with its age. Nothing
   is retried automatically. Met.

**The exception to ADR-0021.** For calls the person's browser makes, and
for no other caller, these obligations are met as far as a browser can:

- obligation 1: a system the page acts on has two doors, the host's
  transport and the page's module, because the host accepts no request and
  so cannot carry the page's calls;
- obligation 3: admission is a read of the token's own balance, not a
  reservation in the budget record, so a person's act competes with the
  host's passes without holding a share;
- obligation 5: the host's cost ledger never receives the page's counts.
  The host's balance read shows the browser's spend only as unattributed,
  as it does for command-line calls whose answers it cannot read.

The reason is ADR-0019's: a host route that
took the page's calls would let any process running as the person press it.
The cost is bounded because each act is a person's click and a handful of
calls. The exception ends if a separate pass identity or attested proof enables a
write route the person's acts may use on the host or the
[hub](../../GLOSSARY.md).

### What the unlock does not prove

The unlock shows the page that the person is at the device and protects a
lost or borrowed one. It tells the forge and the line nothing about who
sent an act, and it does not defend against a host that serves a tampered
page, which can read the token while it is unlocked. This record amends
the phone contract and ADR-0019; it does not
amend the rule that a person merges
([ADR-0003](ADR-0003-a-person-merges.md)) or ADR-0013's rule against a
resident coordinator.

## Alternatives considered

- **The stored token of ADR-0019 on every device, with no unlock.**
  Kept as the setting a person may choose; rejected as a phone's default,
  since a lost phone gives its finder the token.
- **A fingerprint prompt in front of a token kept in plain storage.** The
  prompt protects nothing a reader of the storage cannot skip; rejected.
- **A phone that stays read-only without the unlock.** It would take away
  the phone Send ADR-0019 already gives; rejected.
- **A host write route behind a passkey.** ADR-0019 rejects it, and
  it would let the host's own processes write; rejected.
- **Treating the unlock as proof to the line.** The forge sees only a token
  and cannot check the browser's local check; rejected.
- **Recording the page's costs on the host.** It needs a host route that
  accepts the page's requests; rejected for the reason above, which the
  exception records instead.

## Consequences

People act from a phone with the same confirmation as on a desktop, except
merging. A phone keeps its token encrypted by default. Browsers and
credentials differ, so the unlock needs a probe and a clear message where
it is unavailable. Losing the credential means a new token and a new
enrollment. A tampered page and the browser's memory remain risks. The
host's budget sees a person's acts late and unattributed, within the bound
above. No stronger proof of the author exists while shared-login comments
remain an accepted risk
([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).

## Extraction (decisions-become-checks)

Not mechanically checkable until the acts are built. No decision-rules
catalog exists in this repository. The implementation tests the refusal of
a merge on a phone, of any send over plain HTTP from a non-loopback
origin (and, separately, of any phone write over plain HTTP, which the
stricter phone rule forbids), of a request address built from a record's
URL or reached by a redirect, of a missing key-derivation result, of an
act below the budget floor and of one admitted on a stale balance or on
another login's balance; expiry after a
suspended tab resumes; a session length above 4 hours refused; a confirmation invalidated by a changed head; and
that no plaintext token is stored while the unlock is on. Review checks
that the page writes only through the existing request writers and its one
module per system, and that the host receives no act. The nested dashboard
instructions link this record when those parts are introduced.

## Amendments

### 2026-12-20 — the hosted Hub's dashboard may ask the Hub to merge (v1.1)

Touches the Decision and Alternatives sections. This record keeps every act on
the path from the person's browser to the forge, because a host that accepted
the page's acts would let any process running as the person press them. For one
act, a merge from the hosted Hub's dashboard, the Hub now takes the request and
a trusted host carries it out
([ADR-0003 v1.4](ADR-0003-a-person-merges.md),
[design](../../design/merge-from-dashboard.md)).

- **What protects the route.** The person's dashboard session, the origin and
  cross-site request checks, the exact commit shown to the person, and a
  capability granted for merging. None of them proves that a person is at the
  device.
- **The risk above, and its condition.** The route stays off until every host
  that runs agents has shown that an agent there can neither read the person's
  session nor reach the dashboard as that person. What remains is a program the
  person runs under their own account outside Jig. Such a program can already
  use that person's forge login, so the route gives it no new power.
- **On a phone.** "No merge on a phone" guarded against a browser that merges by
  itself, with a token kept on the phone and nothing behind it that checks. Here
  the press is a request, the owner's host merges after judging everything
  again, and the phone holds no forge credential. So a person may ask for a
  merge from a phone as from a computer. A change to protected paths still needs
  a computer until the Hub can verify a device unlock. The Hub tells a phone by
  the browser's headers, which a person can change, so this guards against a
  hurried look and is not proof.
- **What is unchanged.** A browser that merges with its own token still never
  does so on a phone, and a phone's token still has no right to merge. Every
  other act keeps its path and the exception to ADR-0021, since no attested proof
  enables this route.

### 2026-12-20 — the hosted Hub's dashboard dispatches directly to the Hub (v1.2)

Touches the Decision and Alternatives sections. For hosted GitHub issues,
Relay's **Dispatch** previously added `jig:hub-pickup` on GitHub alone, leaving
the Hub to notice the label only on its five-minute listing within its GitHub
request budget. Dispatch now sends a Hub command (`work.dispatch`,
`OP-VIEW-21`) directly to the Hub first, and then puts the configured pickup
label (`jig:hub-pickup`) on the GitHub issue from the browser.

- **Why this is not a Hub forge write.** The Hub records an offer for its
  enrolled host; it writes nothing to GitHub for this command and receives no
  browser forge credential. No new credential is kept in the browser.
- **What protects the route.** The person's authenticated human dashboard
  session (through the front or auth listener), exact `Origin` and `X-Jig-Csrf`
  checks, a viewer grant carrying `work.operate` and `work.read` for the
  issue's repository, `expectedEvidenceRevision`, and keyed idempotency
  (`idempotencyKey`) serialized on the Hub's offer turn so double clicks and
  concurrent tabs produce one offer.
- **Order of command and label, and why.** Relay sends `work.dispatch` to the
  Hub **first**, and writes `jig:hub-pickup` to GitHub **second** using the
  person's existing browser token when unlocked. Putting the Hub command first
  ensures a Relay pickup label never exists without a Hub dispatch behind it
  (avoiding labels stranded while the Hub's read budget is spent) and ensures a
  Hub refusal (hold, open blocker, missing `work.operate`, quarantine, already
  started) writes no label. The cost is that a label failure or absent browser
  token after Hub acceptance leaves a dispatched issue without the GitHub
  label; Relay explicitly reports that state and offers to add the label
  without sending `work.dispatch` again.
- **The label is not new evidence.** A label change normally ends an offer and
  its attempt. The Hub keeps the configured pickup label with the offer, so the
  label that follows ends neither; any other change still does.
- **What stays unchanged.** Labels added on GitHub by other actors remain
  picked up by the Hub's own reads and evaluator unchanged. Other browser acts
  keep their ADR-0019 / ADR-0023 path and outbound-call rules.

### 2026-12-22 — the Hub takes the answer to a hosted agent's question (v1.3)

Touches the Decision section. The answer to a question that a hosted agent
returned as the result of its attempt goes from the dashboard to the Hub
([ADR-0036](ADR-0036-an-agent-asks-through-a-question-result-and-the-hub-takes-the-answer.md)).
It needs the person's dashboard session and the origin and cross-site request
checks. It also needs hosts whose agents are verified to be unable to reach the
dashboard, as publishing from it does. It writes nothing on GitHub or in the
tracker. Every other browser act keeps its path, the answer to a decision that a
drive parked included.

### 2026-12-29 — the Hub takes the answer to a topic's ordinary question (v1.4)

Touches the Decision section and the proof about hosts of v1.1 and v1.3. Decided
and not built yet: the answer to an ordinary question in a
[topic](../../GLOSSARY.md) will go from the dashboard to the Hub, a new path
beside the ones above
([ADR-0039](ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md)).
It needs the person's dashboard session and the origin and cross-site request
checks. These rules of this record do not apply to it:

- **No proof about hosts.** An agent that can reach the dashboard could press the
  button. It would gain no right by it, since such an answer authorizes nothing
  and the person can change it. Questions that would authorize something are
  protected, and the first release takes no answer to them.
- **No confirmation for each act.** One press sends the answer, with what follows
  from it on the screen.

It writes nothing on GitHub or in the tracker. Every other browser act keeps its
path, its confirmation and its proof.
