---
title: "ADR-0019: The dashboard's page answers a parked decision as the person"
type: adr
status: amended
description: "The dispatch dashboard's page may post a parked decision's answer: from the browser, to the forge's API, with the fine-grained token the person pasted into that browser for the target repository's owner, one per forge account, which the host never receives; the dashboard's server writes nothing itself, and its one route that leads to a write is a guarded act route on its private socket, off by default, that hands a granted person's confirmed act to `jig send` and marks the answer `via: hub`, never attested; the dispatcher never relays an answer, and the answer is trusted as one `jig send` writes from a terminal while a shared login leaves separating a pass's comment from a person's as an accepted risk"
lifecycle: permanent
version: "1.5"
last_updated: 2026-12-24
owner: maintainers
decision_date: 2026-11-12
supersedes: ~
superseded_by: ~
tags: [adr, dashboard, security, answers, dispatcher]
---

# ADR-0019: The dashboard's page answers a parked decision as the person

**Status:** Amended · **Date:** 2026-11-12 · **Deciders:** Jig's maintainers through pull-request review

## Context

A drive parks a decision it may not make alone and waits for a person's
answer: an `answer <key>:` line in a comment on its pull request, read by
the re-arm from an author the forge vouches for
([structured answers](../../design/structured-answers.md)). The
[dispatch dashboard](../../GLOSSARY.md) shows each parked decision with its
options, lets a person pick and copies the comment that answers it; the
person then pastes it on the pull request, or runs `jig send` in a
terminal. On a phone, away from a terminal, the paste is the slowest step
of the act the dashboard's Needs you view exists for.

The forces:

- **The host must not gain a route that accepts a request**
  ([ADR-0013](ADR-0013-records-not-a-daemon.md)). A host's dashboard
  answers reads only, and its passes run with the person's forge login, so
  a write button the host serves could be pressed by any process running
  as the person, a pass included.
- **Shared-login comments are an accepted risk.** Under the
  [pass trust boundary](../../GLOSSARY.md#pass-trust-boundary)
  ([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
  nothing separates a comment a pass posts under the person's login from the
  person's own, so no surface can offer stronger proof of a person than
  `jig send` does, and a pass that holds the login can already post an answer
  without any surface.
- **A phone has no terminal**, and the dashboard's phone scope must answer
  as well as read.

## Decision

The dashboard's page may submit a parked decision's answer, and does it
from the browser, as the person:

- The person pastes a fine-grained GitHub token per GitHub account they
  answer as, each in the browser that sends with it. The page tests each
  with GitHub (`GET /user`), names the login it signs in as, keeps it in
  that browser's local storage alone with the repository owners it answers
  for, and forgets each on request, leaving the others kept. A card sends
  with the token for its target repository's owner
  ([Which token a card sends with](#which-token-a-card-sends-with)).
- A card's **Send** posts, for each decision it answers, the comment
  `jig send` writes: the answer line Copy takes (`approve` or
  `choose <name>` with the decision's digest, or the person's own words
  ending with that digest), any note line, and the hidden `drive-answer`
  record with the writer, whose host is `dashboard (browser)`, and for a
  pick the digest and the choice. The shared module that builds
  `jig send`'s comment builds it, and the page posts it directly to the
  forge's REST API.
- Send is held back until an option is picked on the card, or the person
  has written an answer in their own words: an approval nobody picked is
  Copy's alone. Every send takes a second step: Send
  shows the target, the login of the token that will post and the exact
  answer, and Confirm send posts. A change to the target, the decision's
  framing, the answer or the token the card sends with (replaced,
  forgotten, or another token now answering for its owner) asks for a new
  confirmation; a change to another token does not. A guarded pick also takes the second
  step to copy.
- Send is offered only when the page came over HTTPS, from loopback
  (`localhost`, 127.0.0.0/8, `::1`); on any other plain-HTTP address the card says why it
  has none.
- Send works on a phone as on a desktop.
- The dashboard's server never receives the token or the comment Send
  posts, and the dispatcher never relays an answer. Its one route that
  leads to a write is the guarded act route below, which is off unless the
  host's owner turns it on and hands the act to `jig send`.
- Where the machine file sets `dashboard.acts`, the server takes a
  person's act on its private socket alone
  ([The act route](#the-act-route)); Send stays, and is the way to answer
  from a page where acts are off.
- The page's content security policy lets it connect to its own server and
  `https://api.github.com` alone, and runs only its own script.
- An answer the page posts is trusted as one `jig send` posts from a
  terminal, by the person's login, while a shared login leaves separating a
  pass's comments from a person's as an accepted risk
  ([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)).

Send is offered only where a station reads an answer comment on a GitHub
issue or pull request (a parked drive's decisions, and the pickup,
follow-up and recovery decisions the dispatcher frames); any other card
keeps Copy and says why it has no Send.

### Which token a card sends with

A person may answer as more than one GitHub account: an organization can
require its own identity for its repositories while other owners'
repositories are reached as another. So the page keeps one token per
account, and each names the repository owners it answers for: an owner
such as `example-org` covers every `example-org/*` repository.

- **The choice.** A card sends with the token that names its target
  repository's owner (the repository the comment posts to), compared
  without case, as GitHub compares owners and logins. When none names it,
  the card sends with the one token that names no owner, which answers for
  every owner no other token names; with no such token, the card has no
  Send, names the owner no token answers for and points at the settings,
  and Copy still works.
- **No silent choice.** One owner maps to at most one token, at most one
  token names no owner, and one account keeps one token: the settings
  panel refuses a token or a mapping that would break any of these and
  says which token holds the owner, rather than choosing between tokens.
  A newly tested token for an account already kept replaces that token.
- **Who answered.** The confirmation, the posted record's writer and the
  card's "Sent here" all name the chosen token's login, and the tick's
  outcome names the answer's author as it does for any answer.
- **Everything else holds for each token.** The transport rule, local
  storage alone, forgetting on request, the content security policy and
  the uncertainty below, which is kept by writer and decision, so an
  uncertain answer under one account holds back only that account's same
  answer.
- **A browser that kept one token before** keeps it: it reads as the token
  that names no owner, so it answers for every owner as it did, until the
  person names owners for it or adds a token for another account.

### The act route

A host's owner may turn on a route that takes a person's act through the
dashboard's private socket and hands it to `jig send`, the only writer
(`dashboard.acts`, [CONFIGURATION.md](../../plugin/CONFIGURATION.md)):

- **Off by default.** Without `dashboard.acts`, the act paths do not exist
  and the server answers as a reader alone.
- **Socket only.** The paths exist on the private socket, which only the
  reader's user and root can open and a private-network front targets;
  never on the address `dashboard.listen` names.
- **A listed login on a granted device.** Each request needs a tailnet
  login `dashboard.acts.logins` lists, as the front names it, and the
  tailnet grant's capability `jig-harness.dev/cap/dashboard` with
  `acts: true` for the device.
- **Plan, then send.** A plan runs `jig send … --dry-run` and answers the
  plan, its digest and a single-use nonce for that login, good for five
  minutes; a send names the nonce and the digest, and runs the same
  command once without `--dry-run`, after running the plan again and finding
  its digest unchanged. Both need the dashboard's own
  origin, `Sec-Fetch-Site: same-origin` and a JSON object body.
- **Bounded.** `merge` is never an act: merging stays a person's act at the
  terminal. At most ten sends a minute, and one act in flight per target.
- **Recorded.** Every send (a `started` line before it runs) and every refused act request is a line in the act log,
  `acts.jsonl`, with the tailnet login, the forge login, the command, the
  digest, the exit and the undo text.
- **Never attested.** `jig send` marks an answer it writes for the route
  with `via: "hub"`. Such an answer counts as one `jig send` writes, and is
  never an [attested class](../../GLOSSARY.md)'s answer: the route proves
  a listed login on a granted device to the host, not a person to the
  drive that reads the answer.

### A send with no answer

A card posts its comments one at a time and stops at the first that fails.
A failure with no answer from GitHub (the connection dropped, or a status
other than 401, 403, 404, 410 or 422, which post nothing) may still have
created the comment, so the page treats that decision's answer as
uncertain:

- **What is tracked.** The page keeps, per card, each answer that may have
  posted, under the writer (the token's login, compared without case, as
  the readers compare it) and the decision's key. The answer is the whole
  comment's answer and note lines, so a changed option or condition is
  another answer. One Send runs per card at a time.
- **What the person sees.** The card says what was not sent and why: which
  answers before it posted (with their links), which one may or may not
  have posted, and which were not attempted. An earlier uncertainty that a
  later failure did not replace stays beside it as "Still unchecked", and
  the card offers **I checked the linked target; allow Send again**.
- **When Send may send again.** Send refuses to post an answer that is
  uncertain for the same writer and decision. A different answer, another
  writer's token, or a decision this send refused or never attempted sends
  as usual. A comment that does post for a decision clears that decision's
  uncertainty; the button clears the card's. The record lives in the
  page's memory, so a reload starts without it, while the links of what
  was sent stay in the browser.

A duplicate the person sends anyway is harmless to the readers, since each
person's latest answer counts.

## Alternatives considered

- **A `POST /answer` route on the dashboard's server, gated by a passkey.**
  Rejected: it needs enrolment and HTTPS before the first answer, and the
  server would write the answer itself rather than hand it to `jig send`.
  Under a shared login (an accepted risk in
  [MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
  the answer it posts is still the person's login's comment,
  so the passkey proves a person to the dashboard, not to the drive that
  reads the answer.
- **A token per repository rather than per owner.** Rejected: the token
  a person can use is decided by the account that reaches the repository,
  and an owner's repositories are reached by one account, so naming each
  repository adds a mapping per repository and nothing a person can tell
  apart. Owner is the granularity the tokens are chosen by; a repository
  that needs another account than its owner's would reopen it.
- **A sign-in through a GitHub App** (weighed in v1.4). GitHub's device
  flow gives the page a token that acts as the person, limited to what
  both the person and the App may do, which ends after eight hours and
  renews from a refresh token. Taken as an option beside the pasted token:
  see [the amendment](#2026-12-21--sign-in-through-the-hubs-github-app-v14).
- **Copy and paste only.** Rejected: it keeps the host read-only at the
  cost of the slowest step on a phone, and adds no safety a pass holding
  the login does not already bypass.

## Consequences

### Benefits

- A person answers a parked decision from any browser, with a pick and a
  confirming tap, a phone's included, with no terminal and, where acts are
  off, no route into the host.
- The comment is the one `jig send` and a paste write, so the re-arm and
  every reader of answers read it unchanged.

### Costs

- Each token is as safe as the page's origin and the browser that keeps
  it: a script injected into the page could read it, which the strict
  content security policy and rendering every record's text as data guard
  against, and a narrow scope (the dashboard's repositories, Issues and
  Pull requests only, a short expiry) limits. Over plain HTTP, someone on
  the network path who can change the page could read it, so Send is
  offered only over HTTPS or loopback.
- Any process of the person's account on the device whose browser keeps
  the token can read it, as it can read a terminal's credential.
- Send reaches github.com only; a pull request on another forge keeps Copy.
- A card of several decisions posts several comments, one per decision,
  since a comment carries one record.
- Where acts are on, any process running as the reader's user, or as
  root, can open the socket and set the front's headers itself, and the
  act log records it under the login it named. That includes a session
  the line launched, which `jig send` refuses a person's verbs when it
  runs them itself: through the socket it reaches them, since the route
  runs `jig send` without the line's variables. Because the
  [pass trust boundary](../../GLOSSARY.md#pass-trust-boundary) accepts
  same-user bypasses on a host
  ([MECHANISMS.md](../../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)),
  turning acts on trusts every process of that user as the person.

## When to reopen

Reopen this when one of these holds:

- a separate pass identity or attested proof separates a person's answer
  from a pass's, and that proof needs something the browser does not hold;
- a station reads an answer from somewhere other than a comment on a
  GitHub issue or pull request, or another forge's pull requests are
  parked on;
- a second person acts through one dashboard;
- one owner's repositories need tokens of different accounts.

## Amendments

### 2026-11-23 · One token per GitHub account, chosen by the repository's owner (v1.1)

Touches the Decision and Alternatives sections. The page keeps one token per
GitHub account, each naming the repository owners it answers for, and a
card sends with the token for its target repository's owner
([Which token a card sends with](#which-token-a-card-sends-with)). The
transport, storage, forgetting and trust rules hold for each token as they
held for the one.

### 2026-11-30 · A guarded act route on the private socket (v1.2)

Touches the Decision section and adds [The act route](#the-act-route).
The maintainers approved a route on the dashboard's private socket that
takes a person's act and hands it to `jig send`: off by default behind
`dashboard.acts`, on the socket only, for a listed tailnet login on a
device the tailnet grant's capability names, behind same-origin,
`Sec-Fetch-Site`, a single-use nonce and the plan's digest, with
`jig send` the only writer, every act and refusal in `acts.jsonl`, no
merge, ten sends a minute and one act in flight per target. Browser Send
stays, and is the way to answer where acts are off. Answers the route
sends are marked `via: "hub"` and are never attested.

### 2026-12-20 · Direct Hub dispatch from the hosted Hub's dashboard (v1.3)

Cross-references [ADR-0023 v1.2](ADR-0023-browser-actions-use-a-local-unlock.md#2026-12-20--the-hosted-hubs-dashboard-dispatches-directly-to-the-hub-v12).
Dispatching a hosted GitHub issue from the Hub's dashboard sends the Hub's own
`work.dispatch` (`OP-VIEW-21`) command first under the person's dashboard
session, `Origin` and `X-Jig-Csrf` checks, and `work.operate` grant, and then
adds the configured pickup label on GitHub from the browser as the visible
record. This is a Hub command, not a Hub forge write: the Hub never holds or
uses a personal forge token for it, no new browser credential is introduced,
and browser Send for parked answers stays unchanged.

### 2026-12-21 · Sign in through the Hub's GitHub App (v1.4)

Touches the Decision and Alternatives sections. Besides a pasted
fine-grained token, the page may sign the person in through the GitHub App
the Hub already uses for its own installation tokens, with GitHub's device
flow, because the dashboard is private and has no public callback address.
The result is one more kept credential of the person's account: chosen by
owner, kept, encrypted and forgotten as a pasted token is.

- **Where the refresh token lives: in the browser,** in the same vault as
  a pasted token, encrypted while
  [ADR-0023](ADR-0023-browser-actions-use-a-local-unlock.md)'s local unlock
  is on.
  Keeping it in the front would put a credential that writes as the person
  on the machine that runs the Hub and its hosts, which this decision keeps
  free of any: nothing the Hub or a host holds can write as the person.
- **The front passes the flow on and keeps nothing.** GitHub answers the
  device-flow and token addresses to no web page, so the page asks its own
  front, which forwards only the flow's fields, names the App's public
  client ID itself, and neither stores nor logs a token. The Hub never
  receives these requests.
- **No silent fallback.** The page renews the token from its refresh token
  shortly before it ends, one renewal at a time across the browser's tabs,
  since GitHub takes each refresh token once. When GitHub refuses the renewal, or
  answers 401 to the token, the act stops with a message to sign in again;
  no other kept token answers in its place.
- **Not on a phone.** ADR-0023 keeps a credential that can merge off a
  phone. The App's token has every permission of the App, and the page
  cannot prove which those are, so a phone keeps to a pasted token.
- **Separate from the Hub's own token.** The Hub's installation token and
  the person's token come from the same App and serve different acts:
  neither is used for the other's.

### Direct dispatch of a Linear issue from Relay Work

Relay sends the same authenticated `work.dispatch` command for a Linear
issue. The Hub checks the captured issue, the repository grant and the
verified team binding to the repository's stable ID. It then asks Linear
itself for the issue's state and assignee, and refuses one that is in
Triage, started, assigned or closed, or that Linear does not answer for.
A successful command records the offer before the Hub tries to add the
configured pickup label to the issue. The Hub uses its own configured Linear source key within
its outbound budget. A read-only key can still dispatch, and Relay reports
when the label could not be confirmed. Replaying a receipt can check for
the label without issuing another mutation.

### 2026-12-24 · An answer in the person's own words (v1.5)

Touches the Decision section. Besides picking an option, a card may send
an answer in the person's own words
([#4242](https://github.com/jig-harness/jig/issues/4242)). Its one answer
line ends with the decision's digest, as a pick's does, and its
`drive-answer` record is the one `jig send`'s shared writer gives a free
answer: the writer and the pull request, no digest or choice payload. The
digest in the line is what binds it: the stations read an answer naming
another digest as stale. The preview and the send read the question
again, so a question reframed or parked again since the card opened
refuses the send and posts nothing. Words the stations would read as
`approve` or `choose <option>`, or that name a digest of their own, are
refused in favour of picking that option. The token, its choice, the
second step and the trust rules hold as they hold for a pick.
