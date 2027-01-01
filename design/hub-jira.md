# Jira Cloud as a source of the hosted Hub: design

**What problem this solves.** The hosted Hub reads issues from GitHub,
Linear and Jira Cloud, and starts work on them. A Jira issue it claims, but it
does not report back on it after the merge yet. With this built, a team keeps its code on GitHub
and its issues in Jira Cloud, and the Hub serves those issues as it serves
Linear's.

This is the design of [plan.md](plan.md) item 65. Steps 1 to 4 of its
[build order](#build-order) and step 6 are built, and of step 5 the consent, the callback
on the Hub's machine, the setup check, the renewal with its budget, and the alarm
for a sign-in that needs a person.

## What it starts from

**The Hub's core is neutral; its edges are not.** Issue identity, offers,
leases, blockers and the checks of who may start work do not depend on the
tracker. The code around them chooses by the kind of source, which is read
from the source instance's ID in one place
([`source-kind.ts`](../packages/protocol/src/source-kind.ts)): a Jira site's
is `jira.<cloudId>`. The dispatcher refuses an issue of a kind it has no
tracker for. In the Hub, the settings file keeps one entry per kind
(`sources.github`, `sources.linear`, `sources.jira`). The subjects the Hub serves and the
pickup labels come from one list of typed sources
([`sources-config.ts`](../packages/hub/src/program/sources-config.ts)), and
the breaker keys, the tracker's lister and the webhook's route and signature
check are each chosen by kind. What only one kind has is still built from
that kind's own entry: its reader, its share of the budget, its credential
files, its webhook handler and how its issues map to a repository. A new
kind brings its own. A source with a REST API reads through
[`rest-transport.ts`](../packages/hub/src/adapters/sources/rest-transport.ts),
which shares the breaker, the budget and the quota wait with the GraphQL
sources.

**The Hub has a small Jira reader of its own**
([`jira-reader.ts`](../packages/hub/src/intake/jira-reader.ts)). The harness
package depends on the Hub's, so the Hub cannot import the Jira core from it.
A project is known by its numeric ID, and an issue by its own, because both
stay when somebody renames the project's key. People see the key.

**The pure Jira core is separate from the harness's runtime.** It sits under
[`packages/harness/src/shared/tracker/jira/core/`](../packages/harness/src/shared/tracker/jira/core/)
with no file, home-directory, process or environment access: the credential,
the quota store and the lock are passed in. The harness's adapter in
[`packages/harness/src/shared/tracker/jira/`](../packages/harness/src/shared/tracker/jira/)
is a thin wrapper that supplies them. The core holds the JQL it builds, the
issue model, the conversion to and from Atlassian's document format, pages,
relations, state and field mappings, facets, and how the transport classifies
errors and rate limits, so it can be imported without the harness's runtime.
The Hub and dispatcher packages still bundle only `plugin/shared`
([tools/packages/README.md](../tools/packages/README.md)).

## What is decided

- **Jira Cloud only.** The adapter speaks Jira Cloud's REST API version 3
  only. Atlassian ended sales of new Data Center subscriptions to new
  customers on 2026-03-30, and Data Center
  [reaches its end of life](https://www.atlassian.com/licensing/data-center-end-of-life)
  on 2029-03-28.
- **One account made for the Hub per Jira site, and two ways to sign it in.**
  The first one built is an [OAuth 2.0 (3LO) app](../GLOSSARY.md#3lo-app):
  the customer's site supplies a client id and a secret, and the account made
  for the Hub consents once. The second is a
  [service account](../GLOSSARY.md#service-account), which needs no consent.
  Either way the account has a role on the served projects only, and carries
  two credentials: one that reads, which the Hub holds, and one that reads and
  writes, which only the dispatcher holds. The Hub writes nothing on Jira; the
  claim and every later write are the dispatcher's, as on the forge and on
  Linear
  ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#amendments)).
  [Signing in](#signing-in) has how, and
  [one question](#open-before-the-first-customer) that is open before the
  first customer.
- **A served project has one server.** A Jira project the Hub serves is
  served by that Hub alone: by no other Hub (its
  [source binding](../GLOSSARY.md#source-binding),
  [ADR-0035](../docs/adr/ADR-0035-a-hub-keeps-its-bindings-until-an-owner-adds-a-registry.md)),
  no dispatcher outside the Hub and no skill host. The Hub cannot enforce
  this: its binding is its own record, and nothing outside it excludes
  another server. So setup asks the operator to confirm it for each
  project, and a claim the issue's history shows came from another server
  (see [Claiming](#claiming)) stops the project until the operator confirms
  again. Between such a claim and its discovery two servers can start the
  same issue, and a server that works with a person's credential and writes
  no marker is not discovered.
- **An assignment must be traceable to a person.** Work starts from an
  assignment only when the issue's history shows who made it. An assignee
  set when the issue was created, or by an automation rule, starts nothing.
  The team starts such an issue with the pickup label or a fresh assignment.
- **The first version starts from the pickup label only.** Starting from an
  assignment comes later, under the rule above. Until then an assignment
  starts nothing.
- **Somebody else's change ends only that issue.** When a person, an app, an
  automation rule or the project's own workflow changes the assignee or status
  of an issue that is being claimed, no agent starts on it, the page shows the
  reason, and the project's other issues go on. The project stops only for
  another server's claim marker, or for a change by the Hub's own account that
  no write in the effect ledger explains. The second also happens when a
  customer's automation rule acts as the Hub's account, because the history
  cannot tell that from another server. So setup forbids such a rule
  ([The account](#first-a-3lo-app)).
- **The code stays on GitHub.** Every pull request the Hub publishes goes to
  a GitHub repository, so each served Jira project maps to one.

## How it works

### Reading

The Hub polls each served project with one search for the issues updated
since its last pass (`updated >=` in JQL), started a margin before the
previous cursor so that passes overlap, then reads each changed issue by
its key. JQL reads a date to the minute, in the time zone of the
credential's Jira profile, so the Hub writes the cursor in that zone and
the margin covers a clock change. The cursor moves only once every page of
a pass is read. An update that the index shows later than the overlap is
found by a sweep that lists every open issue of the project, as the Hub's
regular sweep does for the other sources, and those changed in the last day. Jira's search index can lag a
write by "[a few seconds to
minutes](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/)",
so a decision is never made from a search result. After its own writes the
dispatcher names the issues it changed (up to 50) so the next search
includes them. Polling keeps the five-minute floor of [outbound
calls](outbound-calls.md) until the Hub reads how much of Jira's quota is
left; so far it reads only the time that a refusal names. Jira's
"is blocked by" links become the Hub's blockers, and its status categories
and priorities map to the Hub's normalized states and priorities.

Webhooks come after the first version and only shorten the wait
([Webhooks](#webhooks)); polling stays as the sweep that finds what they miss.

### Starting

In the first version, work on a served project starts from the pickup label
only. Later it also starts from a person's assignment to the served identity
that the issue's history attributes to that person. The served identity is the account made
for the Hub. With a 3LO app that account looks like a person's in Jira, so the
Hub knows it by its account ID, never by its kind: a change made by that ID is
the Hub's own and never counts as a person's assignment, also when somebody
signed in as it by hand. The same rule covers comments and labels: nothing
that account writes is a person's instruction. The Jira core's check of a
comment's author goes by the kind of account and would trust it, so the Hub
and the dispatcher ask for the ID first.

### Claiming

Jira has no conditional write: no compare-and-set on assignment, transition,
comment or issue property. So Jira cannot be the lock.

Jira also gives no receipt: it answers an assignment and a transition with an
empty 204, so only the issue's history shows what a write did. And all
dispatchers of a Hub act as one account, so an entry's author alone never tells
two of them apart. The lease, the effect ledger and the marker do.

1. **The Hub's lease is the lock.** The Hub grants one exclusive
   tracker-assignment lease per issue; the source instance joins its key.
2. **The dispatcher reads the issue by its ID before it claims,** never by
   search, and refuses when the issue is in progress, already in the
   configured status, or assigned to anybody.
3. **The dispatcher writes the claim:** it records the intent in its effect
   ledger, then sets the assignee, moves the issue to its in-progress
   status and adds a marker comment naming the lease.
   The first version starts work from the pickup label only, so it refuses an
   issue that a person has assigned to the served identity. Starting from an
   assignment comes later ([#5626](https://github.com/jig-harness/jig/issues/5626)).
4. **It checks the claim in the issue's history,** looking only at entries
   that the read before the intent did not show, by their ID and never by
   their time alone. The claim is proved when the history was read to its end
   and shows, for a label pickup, exactly one change of assignee, from nobody
   to ours, and one change to the in-progress status, both by the Hub's own
   account, each explained by one write in the ledger, and nothing else on
   either field; when the lease's marker is there; and when the issue still
   shows both values.
   For an assignment pickup, which comes later: no change of assignee since
   the intent, and the newest change before it made by a person (the start
   rule above). Otherwise:
   - **Something is missing:** it is not shown yet. The dispatcher reads
     again and never sends the write again. After the last read it raises a
     need for a person.
   - **Another account changed the assignee or status,** whether a person, an
     app, an automation rule or an author that Jira does not name: this issue
     ends, and the project goes on. So it does when the customer's workflow
     changed one of them inside the entry of our own transition, when our
     write landed on a value that somebody else had set, and when a marker has
     this Hub's ID and a lease it never gave out but neither the Hub's account
     nor an app wrote it: that is a person's copy.
   - **The Hub's own account made a change that no write explains,** or there
     is a marker with another Hub's ID, whoever wrote it, or one with this
     Hub's ID and a lease it never gave out that the Hub's account or an app
     wrote: the project stops until the operator confirms again that nothing
     else serves it ([below](#stopping-a-project)). Another Hub's account can look like a person's, so its
     marker counts whoever the author is. The first case may be a customer's
     automation rule that acts as the Hub's account; the history cannot tell
     it from another server, so it stops the project too.

   A write explains a change only if Jira applied it or its answer was lost,
   never if Jira refused it. A marker with this Hub's ID and a lease it knows
   is no news, whoever wrote it: a copy can neither prove nor stop anything, and only the
   marker that the Hub's own account wrote for the present lease is proof. The
   Hub knows every lease it ever gave out, not only this issue's, because an
   app that clones an issue takes its markers along. A foreign marker from
   before the operator's last confirmation is no news either, so an old one
   does not block its issue for ever. What the dispatcher cannot understand in
   Jira's answer proves nothing.

   If several apply, the strongest stop wins. Another server that works with
   a person's credential and writes no marker looks like that person's own
   edit; against it only the operator's confirmation guards.
5. **A failed claim takes back only what still looks like its own.** Each
   write (assignee, status, marker) is an entry in the effect ledger. When the
   proof fails or Jira refuses the transition, the dispatcher undoes a write
   only while the issue's history and comments, both read to their end, show
   one change to that field since the intent, by the Hub's account and just
   like that write, and the issue still shows its value. It puts back a
   replaced assignee on the same condition. A comment has no such history: its
   own marker the dispatcher deletes by the comment's ID. After a foreign marker or an
   unexplained change by the Hub's own account it undoes nothing, because the
   change may then be another server's. Anything it cannot undo safely it
   leaves as it is and raises as a need for a person.

   One race remains. Jira has no conditional write, so a change that somebody
   makes between the last read and the undo can be lost. The dispatcher reads
   right before the undo to keep that time short, and reads the history again
   after it until the undo's own entry shows, since the history can be late. An
   undo that started from another value than ours shows that a change was lost,
   and the dispatcher raises a need for a person with the lost value; it does
   not write a third time. If the entry does not show in time, it raises a need
   as well.
6. **A lost answer is settled from history** on the next pass, so an
   uncertain write is not made twice. An issue in progress with the marker
   of the Hub's own live lease is the dispatcher's, not someone else's.

**What the Hub admits.** One attempt makes a write of one name once, and a
Jira attempt changes the status twice and comments twice. So the two parts of
the attempt use different names of the protocol's tracker write:

| Part | Assignee | Status | Comment |
| --- | --- | --- | --- |
| Claim, until the pull request is open | `assign`, to an account | `state-transition` | `comment`, the marker |
| Publication, once this attempt's pull request is open | none | `park-issue` with no label to remove | `operator-comment`, the link |

Every other write, issue or time is refused. The Hub knows the claim's values
again when it reads the issue. A read that Jira dates before a write's history
entry counts as older than the write, so if it shows the write's value it ends
the claim without an agent.

**A moved issue.** Its ID stays and its project changes, so in the new project
it is other work. Once the Hub has read it there, the old project's copy no
longer counts as current: no offer is made on it, and the old attempt gets no
write, no agent and no push, also after the issue was moved back. The Hub sees
only the projects it serves. So the dispatcher compares the issue's project before
each write and before the launch, and a moved issue ends the claim.

#### The claim, step by step

The dispatcher's part up to the proof is
[`jira-claim.ts`](../packages/dispatcher/src/host/jira-claim.ts), and taking a
failed claim back is
[`jira-claim-undo.ts`](../packages/dispatcher/src/host/jira-claim-undo.ts). The
host's attempts reach both through
[`jira-port.ts`](../packages/dispatcher/src/host/jira-port.ts), as they reach
Linear's claim through its port.

1. **Before anything is written:** the token's account, the issue by its ID, the
   transitions that Jira offers and the whole history. The claim is refused when
   the issue is closed, assigned, in progress or held, when it is already in the
   configured status, whatever that status's category, when not exactly one
   transition leads to the configured status, when that status closes an issue,
   or when the transition requires a field without a default. The reason names
   what Jira offers. It is refused as well while a write of an earlier attempt is
   not settled, and needs a person while the marker of an earlier claim of this
   Hub still stands on the issue: that claim ended without taking everything back.
   This goes before every other refusal for what the issue or its workflow shows,
   unless the issue is closed or somebody else has it. Comments that Jig could not
   read to their end do not say that no marker is there. An issue
   that is assigned to the Hub's account without such a marker is refused like any
   other: a dispatcher that ended between the two leaves that, and so does a person.
   The account is checked again whenever the token file holds another token.
2. **The intent goes to disk,** and only if the lease outlasts the deadline of a
   request to Jira.
3. **Each write follows a look** at the history, the comments and the issue, in
   this order, inside the ledger's admission. The issue comes last, so a change
   that the history shows late still shows there. If something is not as this
   claim left it, the write is not sent. Nor is it when the Hub says that the
   project was stopped meanwhile, for whatever reason: the look asks that too.
4. **Each write is settled by what Jira shows,** with the time of its history
   entry, or of the comment. The dispatcher reads at once and then after 1, 2, 4,
   8, 15, 30 and 60 seconds, two minutes in all, also when Jira answers with a
   limit or not at all. It stops at once when Jira asks to be left alone for
   longer. The last request may take 20 seconds more. If the write still does not
   show, its ledger entry stays open and keeps the issue locked, and no agent
   starts. The wait takes no turn in the effect ledger: the host's other launches
   and writes go on in their own order, and nothing else settles this one entry.
5. **The proof is one more look,** and the launch has to ask for it again
   directly before it is handed over, because setting up a workspace takes a
   while. That last look is one single look in the ledger's turn. If it shows
   nothing certain, the launch is not handed over, and the look is repeated
   outside the turn.

**Taking it back.** When no agent starts, also because the Hub refused the
launch, the attempt takes back the status, then the assignee, then the marker,
while it still holds the lease. The status and the assignee are done or left each
by itself. The marker goes only when nothing else of the claim stands, or when
what stands is somebody else's.

- **Before each write** it reads the history, the comments, the Hub's facts and
  the issue, and then the comments once more, as the last request before the
  write. A marker that is new there starts the look again. So a person's change
  can be replaced only between the last read of the issue and the write.
- **The status** goes back only if Jira offers exactly one transition to the old
  one, and that one needs nothing filled in. **The marker** goes only if the
  comment still has exactly Jig's words, and stays while the undo of a field may
  still arrive, because it keeps other servers off the issue. It also stays
  beside a status or an assignee that Jig could not take back: if the Hub never
  gets the word, the next claim knows by it whose they are, and asks a person.
- **The record is on disk before each write.** The Hub admits a write of one name
  once for each attempt, and the claim has used the names, so an undo has no
  entry in the ledger; the claim's own record takes its place. An undo without an
  answer is looked for, for two minutes and again after a restart, and never sent
  a second time.
- **What stays needs a person,** who is told the part and the reason: Jira's own
  words, somebody's change, or the value that an undo replaced. Beside another
  server's marker or an unexplained change by the Hub's account everything stays,
  and the Hub hears of it, also after the lease: it decides whether somebody has
  had the issue since. After a silence it is told again for two minutes. If it has
  not taken that in by then, the hold says what was found and that the project is
  not stopped, also when the claim wrote nothing. The issue is held then, and only
  a person releases it. The Hub cuts a long hold, so its words begin with that
  evidence, then name what an undo replaced and what stands, and end with the
  reason of an agent that had refused. While the lease holds, a Hub that does not
  take the hold is told again by the host's next process. Once the Hub has said
  that the lease is over, it would hold nothing, so it is not asked. A Hub in
  quarantine renews no lease but takes a hold, so it is asked. Evidence that met
  a silence stays with the host, also after the lease, and its next process tells
  it. After a refusal for good it does not.
  An issue that somebody took over is theirs, and needs no other word.

**After a restart.** The next process never goes on with a claim. It settles each
write from what Jira shows, waits for the history as the claim does, tells the Hub
the evidence that it had not told, and takes the claim back while the lease lasts.
A write that nobody can prove stays with the ledger's own question to a person and
keeps the issue locked. That may be one that never went out: the process ended
between the ledger's record and the write. After an ended lease nothing is written
any more. The marker, or the assignee, then keeps the next claim off the issue.

**When the consent ends** during a claim, no agent starts, what stands is told to a
person, and nothing is written later behind their back. If the host is started
again with the consent renewed for the same account, it takes the claim back. With
another account it leaves everything and names the reason.

After a limit at any other step the dispatcher waits as long as Jira asks, within
the lease it was granted, looks at the issue again and takes the same step. The
marker is a comment with one line that a program can read,
`[jig-claim hub=<Hub's ID> lease=<lease ID>]`.

#### Stopping a project

The dispatcher tells the Hub what it found, by the ID and time of the comment
or history entry and one of two reasons: a claim marker of another server, or a
change by the Hub's own account that no write in the ledger explains. The Hub
then offers and claims nothing new in that project, and admits no launch of an
attempt that had claimed an issue there and not launched yet: that attempt ends
without an agent. That costs the issue no try, unless it is the third such end
in a row. What was launched goes on, and so do the site's other projects.

- **What a report can do.** It names no project: the Hub takes the project from
  the issue that the dispatcher holds, or held last, a lease of. So whatever
  somebody writes into Jira stops one project at most, and no report starts one.
  A report names no server, so nobody can say from it how many others there are.
- **What a person sees.** `bind-source list` and `doctor` name the project, the
  command that confirms, and every piece of evidence the Hub keeps: its reason,
  its issue, its ID and its time. The answer to a confirmation names them again,
  also one that came in at the last moment. Health has room for the first piece
  and the number of the others, and refers to `doctor`.
- **When more came than is listed.** The Hub keeps 50 pieces for a project. Of a
  51st it keeps only the mark that more came. It does not count them, because the
  same piece may be told again. `list`, `doctor`, Health and the answer to the
  confirmation then say that the rest is not listed and that the confirmation
  covers it too, up to five minutes before the confirmation. Without the mark
  none of them speaks of more. So one word helps however much came before these
  five minutes. A piece from within them that is not listed stops the project
  once more. If the word covered only the 50, the others would stop the project
  again after each word.
- **What a confirmation covers.** One word of the operator speaks for all
  configured projects of the site, so `list` and `doctor` name the other stopped
  ones before it. They cannot show a project that is not configured, so the word
  does not cover it: if it is stopped, it stays so with its evidence, and the
  time from which on evidence counts there stays that of the last word that
  covered it. Once it is configured again it is shown, and needs a word. The
  first word that covers it ends its own time, so no stop comes back after each
  word. After a confirmation, evidence from more than five minutes before it is
  old, in every project that it covers. The margin is there because the Hub's clock may run ahead of Jira's: without it a
  new marker could look old. Evidence within the margin that had stopped the
  project is known by its ID. Newer evidence stops the project again, and so does
  a known comment that was edited since. Binding the project, also for one more
  repository, counts as the operator's word like a confirmation.
- **What a confirmation never covers.** Evidence is settled with its own time or
  the time of the confirmation, whichever is earlier. So a report dated in the
  future, by mistake or by a lie, stops the project but settles nothing that
  Jira dates after the confirmation, not even under the same ID. The margin does
  not count here. The Hub does not refuse such a report, because its own clock may
  be the one that is behind. In that case the same evidence stops the project
  again until the Hub's clock has passed its time.
- **What the dispatcher asks first.** Whether the project is stopped now, from
  when on evidence counts, what is settled, and which of the lease IDs it found in
  markers this Hub gave out.
  Only those IDs are asked for. A Hub that does not know the question refuses
  it, and the claim ends without an agent.

### Writing back

On publication the dispatcher moves the issue through the team's configured
statuses, adds one comment with the pull request's link (written so that a
replay does not add a second), and files follow-up issues linked to it.
A follow-up's creation and its link are separate entries in the effect
ledger. The created issue carries a marker naming that entry, and after a
lost answer the dispatcher looks for the marker, waiting longer than the
index lag, before it creates again; the link is retried until the history
shows it. The
page shows Jira's refusals in its own words.

**What a dispatcher is told of a site.** Its private `publisher.json` takes a
`jira` section, by the site's source instance ID:

```json
{
  "jira": {
    "jira.<cloud ID>": {
      "tokenFile": "/var/lib/jig-jira/<cloud ID>-write/token",
      "accountId": "<the Hub's account>",
      "projects": {
        "10001": {
          "repository": "acme/app",
          "inProgressStatus": "In Progress"
        }
      }
    }
  }
}
```

- **A project** goes by its numeric ID, and `repository` takes the same
  `{ "default": …, "byLabel": … }` as a Linear team's. A field that the
  dispatcher does not know is refused.
- **The token file** is no link, only its owner has access to it, and it belongs
  to one site. A token that another setting's file holds too is refused, at the
  start and again before each request, because the file is written anew while the
  dispatcher runs. A file that is missing stops this
  site's requests and not the host, because a sign-in that ends takes it away.
- **The address** is always Atlassian's own with the cloud ID. Only a test names
  another one, on its own machine, as `api`.

**What an answer to a write means.** The dispatcher sends each write once.

| Answer | Means |
| --- | --- |
| 204, or 201 for a comment | Applied |
| 400, 403, 404, 409, 413, 415, 422 | Nothing was applied; the reason in Jira's words |
| 401, or no token to send | Nothing was applied, and the sign-in has ended |
| 429, or a 403 whose headers name a spent quota | Nothing was applied; wait for `Retry-After` |
| Anything else, a lost answer or one that cannot be read | Unknown: only the issue shows it |

Each write has a connection of its own: on one that was used before, the
runtime repeats a `PUT` or a `DELETE` by itself when no answer comes. A history
or a list of comments counts as whole only when its last page was read, no entry
came twice, the count is the one Jira names, and each page began with the entry
that ended the one before. An entry that Jira shows late, or a deleted comment,
moves the others while they are read.

Only the claim uses this. A dispatcher without a `jira` section declines each
issue of the site, and every dispatcher declines the follow-up of its merge until
[step 7](#build-order).

### Signing in

Both ways call the site through `api.atlassian.com/ex/jira/<cloudId>`, which
the adapter already speaks, and both end in the same thing for the rest of the
Hub: a file with an access token and the time it ends. So reading, claiming
and writing back do not know which way a site uses.

What this section says about Atlassian was read on 2026-12-24. "Atlassian's
3LO page" is
[OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/).

#### First: a 3LO app

**The account.** The team makes an Atlassian account for the Hub alone, with a
mailbox and a second factor that the team keeps, not one person. It has a role
on the served projects only. It is an ordinary user account, so expect it to
take a Jira seat. A service account cannot do this part: it
"[cannot be used for interactive login](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/)".
Nobody works in Jira as this account, because the claim rules read every
change it makes as the Hub's. No automation rule may act as it either: a
[rule's actor can be any account](https://support.atlassian.com/cloud-automation/docs/run-jira-rules-as-another-user/),
and the history then names that account. Such a change stops the whole project,
so setup asks the operator to confirm that no rule does this.

**The apps.** Signed in as that account, the team creates these apps in
Atlassian's developer console, each with the resource-level grant, whose
tokens work only on the site chosen at consent:

| App | Held by | Scopes |
| --- | --- | --- |
| Read | the Hub | `read:jira-work`, `read:jira-user`, `offline_access` |
| Write, one for each dispatcher | that dispatcher | those, and `write:jira-work` |

- **Reading and writing are separate apps** because "only one grant exists per app for a given
  Atlassian account" and the scopes of a new consent replace the earlier ones
  (Atlassian's 3LO page). One app would give the Hub the dispatcher's rights.
  Both act as the same account, so the claim's proof has one author.
- **The account owns the apps.** An app is private at first: only its owner
  can install it. Owned by the account, it needs no sharing, and it does not
  go when a person does. The console now allows
  [several administrators and a change of owner](https://developer.atlassian.com/cloud/oauth/changelog/);
  add a second one.
- **Each dispatcher needs a write app of its own.** Two machines cannot
  share a refresh token that is replaced at every use. A site with many
  dispatchers is better served by the service account.

**The scopes, least first.** These are Atlassian's
[classic scopes](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/),
which it recommends over the finer ones. `read:jira-work` covers search,
issues, their history and the account's own rights; `read:jira-user` tells who
consented; `write:jira-work` covers assigning, transitions, comments, new
issues and links. It also allows deleting issues, which no classic scope
separates; the finer scopes do, and Atlassian says to use those only where the
classic ones do not fit. So the account's project role must not allow deleting
or administering, and a write app whose account may is refused.
`offline_access` is what makes Atlassian give a refresh token. No `manage:` scope is asked for. A scope added later needs a new
consent, so nothing widens by itself. Jira's create metadata was read in full
with a 3LO token that also had `read:issue-meta:jira`; no issue was created with
one yet, so the live proof of step 7 files one with the scopes above alone.

**Consent, once per app.** A command on the machine that keeps the credential
(the Hub's for the read app, the dispatcher's for the write app) starts it:

1. It makes a random `state` that is used once and ends after ten minutes, and
   prints Atlassian's address. The address also carries a PKCE challenge
   (`S256`), and the exchange its proof, so a code is worth nothing to whoever
   did not start the command. Atlassian's
   [published metadata](https://auth.atlassian.com/.well-known/openid-configuration)
   names `S256`; its 3LO page does not mention PKCE, so whether a wrong proof is
   refused is part of the live proof. The operator opens it in a private window and
   signs in as the Hub's account; in an ordinary window Atlassian would take
   whoever is signed in already.
2. Atlassian sends the browser to the callback,
   `<dashboardOrigin>/sources/jira/callback` on the Hub's
   [front](../GLOSSARY.md#private-network-front). The front, which otherwise drops
   the page's queries, passes this one path with exactly `code`, `state` and
   `error`, each once and bounded in length, and logs none of them. The browser must be on
   the private network, where the front names its person; the Hub asks for no
   session, which a private window does not have. The Hub's `feed` listener
   takes the call from the front only.
   That person must be one whom the Hub admits, and the one whom the command
   named when it started: nobody else's browser finishes or refuses the
   consent. Anybody else pastes the
   address, as below, and so does everybody where the Hub trusts no front.
   A command registers its `state` first: on the Hub's machine over the
   administration socket, on a dispatcher's over that dispatcher's own
   connection. The Hub answers with a secret name for it, takes a `state` once,
   hands the code only to the command that has that name (the `state` itself is
   in the browser's address), and shows "Go back to your terminal". Both are
   in memory; if that Hub process has gone, the operator pastes the address,
   as below.
3. The waiting command collects the code and exchanges it. The exchange needs
   the app's secret, which only that machine has. So the Hub can carry the
   write app's code without being able to use it.
4. The command checks the result before it keeps anything: the token's sites
   (`accessible-resources`) must be exactly the configured one, with the
   scopes above and no other (that list need not show `offline_access`; a
   refresh token in the answer proves it; an answer that names no scopes is
   refused, at a renewal too, since Atlassian's page shows them in both);
   `myself` names the account, and the operator confirms that it is the one made
   for the Hub; its rights must not include administering the site, reaching a
   project the Hub does not serve or, for a write app, deleting or administering
   in any project. The
   account ID that the read app's consent stores is the only one: a
   dispatcher's command gets it from the Hub, and every consent by another
   account is refused, since it would change whose edits count as the Hub's.
   So the read app is consented to first.

**Changing the account,** because it was lost or the site moves to a service
account, is a command of its own. It works only while no claim or write on
that site is open, keeps the earlier IDs as the Hub's own for reading history,
and then asks for every consent again, or on a move to a service account for
its credentials instead. `change-jira-account` does it for one app. The check for
an open claim or write is not built: the operator lets that work end first.

**A site without a public address** loses nothing here: the callback is opened
by the operator's browser, not by Atlassian, so the browser reaching the front
over the private network is enough. Where even that is not possible, the
operator copies the address the browser was sent to, which holds the code and
the `state`, and pastes it into the waiting command. The page itself need not
load. Only webhooks need a public address.

An organization's administrator can
[block apps that users install](https://support.atlassian.com/security-and-access-policies/docs/manage-your-users-third-party-apps/).
Then the consent is refused until they allow it; apps already installed keep
working.

#### Keeping the sign-in

The access token ends after the time Atlassian names in `expires_in`. A new
one costs the refresh token: each use returns a new refresh token and disables
the old one. Atlassian names two limits (3LO page): a refresh token unused for
90 days ends, and for 10 minutes after its use the old one may be sent again
without being taken for a theft. There was also a limit of 365 days;
[Atlassian removed it](https://community.developer.atlassian.com/t/updated-31-january-2022-action-required-deprecating-persistent-refresh-tokens/54172/14).

**One program renews, never the Hub's own process.** `renew-tokens`, which a
timer starts and which already renews the forge's tokens, gets a Jira kind with
a unit of its own. Only it and the consent command read the client secret and
the sign-in file (the refresh token, the account ID, the site and the scopes),
and the consent command replaces that file under the same lock. The Hub and the
dispatcher, which run all the time, read only the access-token file.
So two Hub processes side by side during an upgrade are two readers, not two
renewers. No setting says where a file lies: each sign-in has one folder, named
after its site and its app, below `/var/lib/jig-jira`, which only root can
change ([where root writes](#where-root-writes)). The setting names only the
account that may read the access token. That file belongs to the reader, who
cannot write to the folder; the others belong to root and nobody else reads them.

`renew-tokens` is set up today on the machine that runs the Hub. A dispatcher
on another machine gets the same program, unit and timer for its write app,
and tells the Hub the state of its sign-in, so that the page can show it.

One renewal:

1. **Take the file's lock,** the kind that `renew-tokens` has. It ends with the
   process that holds it. Read the sign-in file only under the lock, so a
   second renewer finds the new token and has nothing to do. The consent
   command takes the lock before it exchanges the code. The longest wait for
   the lock is longer than two deadlines and the writes together.
2. **Renew at half of the access token's life,** so that many attempts are
   left before reading stops. Whether that is due is read from the
   access-token file, and one that is missing or does not belong to the
   sign-in file's last renewal is due at once. The timer runs every minute and at start; a run
   with nothing to renew sends nothing.
3. **Note the attempt and its time in the sign-in file,** then send it with a
   deadline of 15 seconds, as the forge's renewal has. The exchange at consent
   has the same one. So a request that hangs cannot keep the lock.
4. **Write the new refresh token first:** a new file, synced, moved over the
   old one, and the directory synced. Only then write the access-token file.
   A token that is not on disk is never used.
5. **Check the new token as at the consent,** between the two writes: the site,
   the scopes, the account, its rights and the served projects. The reader gets
   only a token that passed. One that did not is dropped. The refusal is written
   into the sign-in file, and then the token that the reader has is taken away. A
   run that was stopped in between is finished by the next one without a request.
   The sign-in remembers the served projects it was checked
   against; another list needs a new consent.

Each request is taken from the outbound budget of the Hub on the same machine
before it is sent. A Hub that does not answer holds nothing back, since the pace
in the sign-in file bounds the renewals too. Before anything is read or sent,
the folder and every directory above it are looked at: a link, another owner than
root or a directory that others may change ends the run. The GitHub renewal
refuses a file below `/var/lib/jig-jira`, and its unit cannot write there.

| What goes wrong | What happens |
| --- | --- |
| The answer is lost | The same run sends the same refresh token once more, and the next runs go on every minute. Within the 10 minutes Atlassian answers it with a new pair. |
| The process is killed before step 4 | The timer starts the next run within a minute. It finds the noted attempt and sends the same refresh token, well within the 10 minutes. |
| The process is killed between the two writes of step 4 | The new refresh token is on disk, the access-token file is still the old one. The next run sees that they do not match and renews at once with the new refresh token. |
| No answer for longer: an outage of Atlassian or the network | The runs go on every minute, slowing to one in three minutes after the first ten. Never slower: an attempt whose answer is lost as the outage ends must be repeated within its 10 minutes. If Atlassian never got a request, the token is unused and still works. If it got one more than 10 minutes ago, the token's successor is lost already, so trying costs nothing. |
| The new token cannot be written, as on a full disk | The note of step 3 is written first, so a disk that is full already stops the run before anything is sent, and the token stays unused. If the new refresh token cannot be written after that, the next run sends the old one again, as after a kill before step 4. If only the access-token file cannot, the next run uses the new one, as after a kill between the two writes. |
| The answer to the exchange at consent is lost | Nothing was kept, and a code is not sent twice. The operator runs the command again. |
| The machine restarts | The files are on disk, and the timer also runs at start. A restart costs the sign-in only when it lost an answer and then took more than 10 minutes, or when consent ended meanwhile, as after 90 days off. |
| The Hub's database is restored | Nothing: the sign-in is not in the database or its [backup](../packages/hub/README.md), so a restore cannot put a used token back. |
| The machine is lost, or its disk goes back to an old image | The old refresh token was used, so Atlassian refuses it. One new consent by the same account for each app whose files were there; the cursor and the claims go on. |
| The answer holds a new refresh token, but no access token that can be used | The new refresh token is kept, since the old one is used up. The reader keeps the access token that passed, and the next runs try again. |
| The new token has other scopes or names none, or does not pass a check | The new refresh token is kept, and the reader's token is taken away. The next try comes after one minute, then two, four and so on up to an hour. On the Hub's machine Health shows a general card, and `status.json` says what to correct. |
| A page of the project list contradicts itself, as a last page that names a next one | The list counts as unreadable, which a check refuses. |
| Atlassian or Jira answers a check with 429 or 5xx, or not at all | Nothing is known against the account: the reader keeps the token that passed, and the runs go on as in an outage. From step 8 on a 429 [holds](#the-calls-and-what-they-cost) them. |
| The Hub's budget is spent | Nothing is sent and no attempt is noted. The next hour's first run goes on. |
| The sign-in file is damaged | Nothing is sent. The operator removes it and consents again, naming the same account, so that no other can take its place. |
| Somebody copies the files to a second machine | Both would renew, and Atlassian would end the sign-in for both. Moving is allowed, copying is not, and a rehearsal of a restore leaves these files out. |
| Atlassian refuses with `invalid_grant` | Under the lock, the sign-in has ended. The program stops trying, records it and takes the reader's token away. Only 400, 401 or 403 with that word ends it (Atlassian's page names 403); any other status, as 429, is an outage. |
| Atlassian refuses the renewal for another reason, as after a wrong client secret | The sign-in is kept and the reader's token taken away. The tries wait longer and longer, as after a failed check. |

The files are root's, the access-token file its reader's. No token, code or
secret is ever in a log, an error or an export.

**When consent ends.** It ends when the account revokes it, an administrator
uninstalls the app, the account's password changes, or nothing renewed for 90
days (3LO page). A
[password policy that expires passwords](https://support.atlassian.com/security-and-access-policies/docs/manage-your-password-policy/)
therefore ends it each time; exempt the account or plan the consent. Then:

- Health shows [a general card](#what-the-page-shows), and Web Push tells the
  operator once, not at every attempt. `status.json` says since when, for which
  site and account, and why; `doctor` will say it from step 8 on, with the one
  command that asks for consent again. An outage raises no such card: Health
  then shows Jira's reads as failing.
- The Hub offers nothing new from that site, and keeps what it shows marked as
  old. Without the write app's consent the dispatcher claims nothing new.
- Work under way goes on and its pull request is published on GitHub. Its
  writes to Jira wait in the effect ledger and are settled from the issue's
  history after the new consent, as after any lost answer.
- After consent by the same account, reading goes on from the stored cursor
  and the sweep runs once.

While all is well `status.json`, and `doctor` from step 8 on, names the account,
the day of consent and the last renewal.

#### Second: a service account

A service account belongs to no person, never signs in through a browser and
has no refresh token, so there is no consent to give or to lose. Step 8 of the
[build order](#build-order) builds what this section describes. What it says
about Atlassian was read on 2026-12-25 and 2026-12-26; what no page says stands
under [what only a live site answers](#what-only-a-live-site-answers).

**The client credential comes first.** Atlassian offers two kinds of credential
for such an account. Step 8 builds the first; the second
[may follow](#a-scoped-api-token-only-if-its-scopes-can-be-read).

| | [OAuth 2.0 client credential](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/) | [Scoped API token](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/) |
| --- | --- | --- |
| What the Hub and the dispatcher hold | An access token that lasts 60 minutes | The credential itself, for 1 to 365 days |
| Scopes | Named in the answer that brings the access token | The page names no way to read them from the token |
| Work for the operator | None until the credential ends or is revoked | A new token at least once a year |
| Needs | The organization's centralized user management | The page names no such need |

**What the operator does.** An organization administrator does steps 1 to 3 in
Atlassian Administration, and root on the machine does the others.

1. **Create the account** under Directory, Service accounts, with the role
   "User" for Jira on this one site and nothing else: it
   "[can only reach the sites and apps you give it a role on](https://support.atlassian.com/atlassian-ai-gateway/docs/authenticate-with-a-service-account/)".
2. **Give it a role on the served projects only,** one that may be assigned
   issues and may neither delete nor administer; a dispatcher also needs to
   assign, transition, comment on, create and link issues. Where the site's
   default groups open other projects to every user, close those to this
   account; setup refuses it otherwise.
3. **Create one OAuth 2.0 credential for each holder,** all with a client
   secret: one for the Hub with the scopes `read:jira-work` and
   `read:jira-user`, and one for each dispatcher with those and
   `write:jira-work`. Whether these scopes reach the rights check of all
   projects at once is [not settled](#what-only-a-live-site-answers). No two
   holders share one, also not a Hub and a dispatcher on one machine, so each
   can be revoked alone. Scopes
   [cannot be changed later](https://support.atlassian.com/atlassian-ai-gateway/docs/authenticate-with-a-service-account/).
   Look on the account's Credentials tab whether it names an end.
4. **For each holder, on its machine,** write the configuration of
   `renew-tokens`: `"signIn": "service-account"` and the `app`, `cloudId`,
   `projects`, `reader` and, on the machine of a running Hub, `hub` that a 3LO
   app's has; `clientId` and `callback` are refused. Without `signIn` a configuration means a 3LO app. A Hub and a
   dispatcher on one machine run as two accounts of that machine.
5. **Hand the credential over** in the file `credential.next` in the sign-in's
   [folder](#where-root-writes), owned by root with mode 600: the client ID on
   the first line, the secret on the second.
6. **Run `sign-in-jira <configuration> --ends <date or none>`,** on the Hub's
   machine first. A dispatcher's needs `--account <account ID>` too, with the
   ID that the Hub's run showed. The command checks, then shows the site, the
   account, the scopes and each served project. The operator confirms that this
   is the account made for the Hub and that nothing else serves these projects:
   no other Hub, no dispatcher outside this one and no skill host.
7. **Turn on the timer** that a 3LO app has: the same unit, once a minute.

**Where the secret lies.** `sign-in.json` in the sign-in's folder holds the
client ID and secret together with the account, the site, the served projects,
the credential's end and the last renewal. The two are in one file so that they
are replaced at once. Only `sign-in-jira` and `renew-tokens` read it.
The Hub or the dispatcher reads the access-token file and the hold beside it
([below](#the-calls-and-what-they-cost)), so what
it can lose is a token of an hour. The Hub never has a dispatcher's credential.
The folder stays out of backups and copies, and no secret or token is in a
log, an error, the status file or an export. Step 6 puts the token file on the
dispatcher's list of files that no agent may see.

##### What every new token must pass

Setup and every renewal trade the credential for an access token and then ask
the same questions in this order. A token is handed on only after all of them.

| Asked | Refused |
| --- | --- |
| The exchange | Anything but an access token with a life and a `scope` that can be read. The scopes must be those that step 3 lists for this `app`, no more and no fewer. |
| [Atlassian's introspection](https://developer.atlassian.com/cloud/oauth/getting-started/token-introspection/) of the token (`POST https://auth.atlassian.com/introspect`) | A token that is not `active`, or a `scope` that is missing, cannot be read or differs from that list. |
| `accessible-resources` | Anything but a list with exactly the configured site. |
| `myself` on that site | An `accountType` other than `app`; an `appType` that is given and is not `service`; an account other than the one named or kept. |
| `mypermissions` without a project, which [answers for any project](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-permissions/) | `ADMINISTER`, `ADMINISTER_PROJECTS`, `DELETE_ISSUES`, `DELETE_ALL_COMMENTS`, `DELETE_ALL_ATTACHMENTS` or `DELETE_ALL_WORKLOGS`; an answer that leaves one of them out. |
| The projects it can see | One that is not served, a served one that is missing or has another ID than at setup, or a list that does not end within ten pages. |
| `permissions/check` for all served projects at once, whose scope is [not settled](#what-only-a-live-site-answers) | A served project without `BROWSE_PROJECTS` or `ASSIGNABLE_USER`; for a dispatcher also one without `ASSIGN_ISSUES`, `TRANSITION_ISSUES`, `ADD_COMMENTS`, `CREATE_ISSUES` or `LINK_ISSUES`. |

- **A refusal** is one of the answers in the table, an answer without what the
  table asks for, or any 4xx but 408 and 429. The new token is dropped, and the renewal takes the
  old one away too ([below](#when-a-sign-in-is-refused-or-withdrawn)).
- **No answer,** a 408, a 429 or a 5xx, is not a refusal. The new token is
  dropped, and the old one, which passed these checks, stays until its end.
- **The credential's known end** removes the access file by itself: the first run
  after the end that `--ends` names writes `refused` with that end as the
  reason, then takes the file away, and asks Atlassian and Jira nothing, also
  while neither can be reached.
- **The served projects belong to the sign-in.** `sign-in.json` keeps the
  `app`, the `cloudId` and the key and ID of each project that setup checked.
  When the configuration names others, the sign-in no longer holds: the
  renewal sends nothing, writes `refused` down, takes the token away and asks
  for `sign-in-jira` again, where the operator confirms the new list. The ID
  catches a key that was given to another project. A 3LO app's sign-in, as built
  in step 5, keeps the keys alone and takes the token away without the note.
  Step 8 brings it the note, and not the IDs.

**What Jira cannot separate.** The checks and the account's rights together set
these limits, and the scopes alone do not:

- The scope `write:jira-work`
  [includes deleting issues](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/).
  Only the account's rights keep a dispatcher's token from it, which is why the
  rights are asked for at every renewal.
- No scope names a project. A token reaches every project that the account may
  see, and the project list above is the guard.
- An account may have the right to delete its own comments, and one that may
  transition an issue may use every transition the workflow offers it. The
  checks do not refuse these.
- A right that somebody grants or takes between two renewals is noticed at the
  next one, half an hour later at most while Atlassian answers.

**Setup** shows the site's address, which the site's own entry in
`accessible-resources` gives, and then asks the operator,
who has five minutes: is this the account made for the Hub, and does nothing
else serve the projects shown? Anything but `yes` to each of the two ends the
command. Until then it writes nothing but the record of its calls and a hold
that Jira asked for, so a new credential that is refused leaves the sign-in that
was there. It takes the renewal's lock only after the `yes`, so a renewal never
waits for a person. It reads the configuration, `credential.next` and
`sign-in.json` before it sends anything, and all three again under the lock. It
ends without a change:

- if the configuration, the credential or the account is not what it checked, or
  if `sign-in.json` was there and is gone or damaged now;
- if a withdrawal, a refusal or an end is written down that was not there
  before, also when it repeats an earlier one. One thing does not count: while a
  new credential is set up, that the exchange or introspection refused the old
  one, or that the old one passed its known end. That says nothing about the new
  one, and it would stop the setup again and again.

So a `yes` puts nothing back that was withdrawn or refused while the operator
was asked.

`consent-jira` holds the lock while it asks, because a code can be exchanged
only once and its answer must be kept in one go. A renewal that meets it waits
75 seconds and leaves the rest to the next runs. It asks about the account only;
step 8 adds the second question to it.

**A 3LO app's account** passes the check of the projects too. How far its rights
are checked is decided by what its app may do:

- **The app that writes is checked in full:** its account may have none of the
  rights in the row of `mypermissions`, at the consent and at every renewal.
- **The app that only reads is asked for `ADMINISTER` alone,** not for the
  project rights. Its token has only `read:` scopes, so it can neither delete nor
  administer in a project, whatever the account may do. On Jira's Free plan
  every account administers every project, so the full check would refuse every
  read app there, and would take nothing away from what its token may do.

A service account gets the full check for both kinds of credential. It needs a
plan that can restrict rights anyway, and its rights are set up for the Hub from
the start. `permissions/check`, introspection and the account's type are asked
for a service account only. The first of these looks for rights that are missing,
not for too many: a 3LO app's account that lacks one can do less, and Jira
refuses that write.

##### Where root writes

`sign-in-jira`, the consent command and `renew-tokens` write with more rights
than the reader of the token has, so no setting names a path. This holds for
both kinds of sign-in, on the Hub's machine and on a dispatcher's:

- **One fixed folder for each sign-in.** All sign-ins of a machine lie below
  `/var/lib/jig-jira`, which belongs to root and which only root may change.
  Each has one folder there, named from the site and the account's role:
  `<cloudId>-read` for the Hub, `<cloudId>-write` for a dispatcher. The folder is
  root's, and nobody else may write in it. It holds `sign-in.json`,
  `status.json`, the lock and `credential.next`, or a 3LO
  app's `client-secret`, all root's with mode 600, and two files that belong to
  the reader with mode 600, `token` and `setup-held.json`. Root replaces these
  two whole; it checks `token` against the digest in `sign-in.json` and never
  reads the other back. The only place where the reader may
  create a file is the subfolder `holder`, for its hold; root makes that folder
  and only reads there. The rule is for the
  way to what root writes; in `holder` root only reads one small plain file, not
  through a link.
- **The setting names only who may read:** `reader`, the number of the machine's
  account that runs the Hub or the dispatcher.
- **A link or `..` is refused before anything else.** At every write, every
  removal and before the lock is opened, each part of the way must be a
  directory that is no link, belongs to root and that nobody else may change,
  and the `cloudId` a plain identifier. Step 5 looks once, at the start of a
  run; step 8 moves the look into the functions that write, remove and lock, for
  both kinds of sign-in.
- **A file is replaced, never opened for writing:** a new file beside it, which
  must not exist yet, synced and moved over the old one.
- **Taking the lock needs no room on the disk.** The lock is a SQLite file. Step
  5 leaves it empty, and SQLite writes a page to lock an empty one, so on a full
  disk no run gets its turn and none can take a token away. Step 8 writes that
  page once, when it finds the lock empty; from then on taking it writes
  nothing.

If one of these fails, nothing is sent, and nothing is written or removed there.
The token that lies there ends within the hour. On the Hub's machine the program
tells the Hub over the administration socket, and the page raises a need at
once. On a dispatcher's machine the run ends with an error in the journal, and
the page raises its need when the token has less than ten minutes left.

##### The calls and what they cost

The calls of the command and the renewal go through one module,
`jira-atlassian.ts`, the only one that sends to Atlassian for a sign-in
([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)). It reads the
time that Jira names in a refusal with the function that the Hub's reader uses,
so a named time means the same on both sides. The Jira core of the harness
cannot be shared, since the harness depends on the Hub's package. Each call has a deadline of 15 seconds and a
limit on the answer's size. No call for a service account is repeated in the same
run; a 3LO app's renewal repeats a lost exchange once. The checks after the
exchange have 30 seconds together.

| | Requests for each credential, with its projects on one page |
| --- | --- |
| One renewal | 7: the exchange, introspection and five to Jira. At most 16, if Jira cuts the list of at most 50 projects into ten pages |
| All well | 14 an hour, from two renewals; 42 for a Hub and two dispatchers |
| Atlassian's sign-in does not answer | 14 in the first hour, then 12: one for each run |
| Jira does not answer | 42 in the first hour, then 36, when it is `accessible-resources` that gets no answer. 98, then 84, when only the last check gets none |
| The credential is refused | 6 in the first hour, then 1; 42, then 7, when it is the last check that refuses |
| The projects have changed, a path is refused, the credential has passed its known end or was withdrawn here, or there is no `sign-in.json` | None |
| One setup | 7, at most 16, within one minute in all, before the operator is asked |

**One allowance.** All sign-ins of a machine, of both kinds, have 240 requests an
hour, whoever starts them, also `consent-jira`, and each is taken from it before
it is sent. It is counted twice, and both must grant it:

- **Root's own record** decides on every machine, also while the Hub is stopped
  or reads no Jira site. It is one database for the machine, `calls.sqlite` in
  `/var/lib/jig-jira` itself, root's with mode 600. The module that sends is
  built from the shared library (`plugin/shared/outbound/`), as ADR-0021 asks:
  its failure classes, its budget, which keeps the holds below, and its cost
  ledger, all in this file. Two things are added. The library's own store lets a
  request go when it cannot be read; the one for this file refuses it. And the
  library follows the limits that a system reports and has no number of its own,
  so the Hub's hourly budget (`window-budget.ts`) counts the 240 before it, in
  the same file. It grants one request at a time: the Hub takes a twentieth of
  the hour at once, which a program that starts every minute would waste. All
  sign-ins draw on one key, so two that run at once cannot spend more together.
- **The Hub's outbound budget** on the same machine is asked over the
  administration socket, as step 5 does. A Hub that does not answer holds
  nothing back, since root's record has counted the request already.

The ledger keeps for seven days how often each kind of request was sent in each
hour and how it ended, under a hash of the client ID. When root's record
cannot be read or written, nothing is sent: the status says `refused` and names
the file, and the operator removes it. When the allowance is spent, nothing is
sent until the next hour, and the status says `waiting`.

**How long a run waits** after one that did not succeed:

- **After a refusal** one minute, then twice as long each time, up to an hour.
- **After no answer** one, two and four minutes, then five each time. A token
  that is renewed at half of its life has about half an hour left then.
- **After its reader changed the token file** the renewal writes a new one at once.
  If that happens again before half of the token's life, it waits as after a
  refusal, so a reader cannot make it send without end.

A time that Atlassian names in a 429 or a 503 is kept when it is longer. The
waits are in `sign-in.json`, so a restart does not shorten them. The operator
need not wait: `sign-in-jira` asks at once, unless a hold stands.

**Holds.** A 429 ends the run, for both kinds of sign-in, and holds the later
calls to that system until the time it names. If it names none, root's programs
hold for 15 minutes, as the Jira core and the shared library do. No renewal
begins while either system is held, so none asks for a token that it cannot
check. Step 5 holds nothing yet: after a 429 its runs go on as in an outage.

A lost answer of a 3LO app cannot wait that long. While Jira alone is held, a
run still sends the same refresh token to Atlassian's sign-in again, within its
ten minutes. It keeps the new refresh token, drops the access token, which it
cannot check, and leaves the rest to the first run after the hold. This passes
no hold: the shared library keeps a record for each system, and the one that is
asked has refused nothing. A price is left. When Atlassian's sign-in itself is
held, or the hour's allowance is spent, the ten minutes can pass, and the
account has to consent again.

The two systems have a hold each, and root keeps both in its own record:

- **Atlassian's sign-in** (`auth.atlassian.com`: the exchange and introspection)
  is asked with this credential by nobody else, so root's record is the only
  one. While it is held the status says `waiting`.
- **Jira** (`api.atlassian.com`) is read by the checks and by the
  credential's holder, so a hold passes both ways, in two files without a secret
  in the sign-in's folder: root's programs write `setup-held.json`, the holder
  `holder/held.json`. Each is replaced whole and holds the time it was written
  and the time that Jira named, or that it named none. Both
  sides look at the other's file before every request to Jira; one request may
  already be under way when the hold appears.
  A setup that meets a hold ends and says until when. Root reads the holder's
  file plain, small and not through a link. A
  hold ends at the time named, and at the latest a day after it was written. A
  file that cannot be read, or was written in the future, holds nothing. So a
  damaged file cannot stop a side for good.

**The Hub keeps its own rule for its own refusals.** Its reader believes a named
time for at most an hour and then asks again. When Jira names none, it waits two
seconds, then twice as long each time, up to a minute, and its own hourly budget
bounds it. That is how it reads every source, and a pause of 15 minutes would
stop all offers for one unclear answer. A hold in the other side's file it keeps
as written: 15 minutes from its writing when Jira named no time. So does root
with the Hub's.

**Where the Hub finds the files.** Beside its token, when
`sources.jira.tokenFile` is exactly `/var/lib/jig-jira/<cloudId>-read/token`
with the `cloudId` of `sources.jira`. The Hub writes only into a `holder` that
is there, and creates none. A token file in another place was not put there by
this sign-in, so the Hub passes no holds and says so once in its log. A
dispatcher does the same with `<cloudId>-write` from step 6 on.

##### Renewal

`renew-tokens` keeps its lock, its deadline of 15 seconds, its
start at half of the token's life and its way of writing. It waits for the lock
longer than a whole renewal can take. It sends
`grant_type=client_credentials` with the ID and the secret as a form to
`https://auth.atlassian.com/oauth/token`, without a scope or an audience, as
Atlassian's page shows. The secret is not used up, so asking twice is harmless
and there are no ten minutes to keep. The order is: note the attempt, ask,
[check the new token](#what-every-new-token-must-pass), write `sign-in.json`
with its digest, then the access-token file.

| What goes wrong | What happens |
| --- | --- |
| Two runs at once on one machine | The second waits for the lock, finds a fresh token and sends nothing. |
| A dispatcher and the Hub | Each has its own credential, folder and timer, also on one machine. They share only the machine's allowance of requests. A machine holds one dispatcher for each site. |
| Root's record of calls cannot be read | Nothing is sent, and the status says `refused`. The operator removes the file; the pace in `sign-in.json` goes on. |
| The process is killed, or the machine restarts | The next run finds no token file that fits `sign-in.json`, or finds it due, and asks anew. |
| The answer is lost | The next run asks anew, after the wait above. The lost token ends by itself. |
| An outage of Atlassian, Jira or the network | The token in use has about half of its life left. The status says `waiting`, since when and why. After the token's end Health shows Jira's reads as failing. |
| A full disk | The attempt cannot be noted, so nothing is sent. A token can still be taken away, since [the lock needs no room](#where-root-writes). |
| Atlassian or a check refuses | The new token is not handed on and the old one is taken away, as the next part says. |
| The Hub's database is restored | Nothing: the sign-in is not in it. |
| An old disk image comes back | Its credential still works unless it was replaced since; then it is `refused`, and the operator hands the current one over. |
| `sign-in.json` is damaged | Nothing is sent. The status says `refused` with that reason, from the configuration alone, since it does not mend itself. A token that passed its checks stays until its end, an hour at most. The operator hands the credential over again with `--account` and `--ends`. |
| There is no `sign-in.json` | Nothing is sent, and an access file that is still there is taken away. The status says `refused`. |

**Replacing a credential,** before its end or after a refusal: create a second
one beside the first, write `credential.next`, run `sign-in-jira` with the
`--ends` of the new one, then revoke the first. Until the new one has passed
every check, the old one stays in use. The command writes `sign-in.json`, the
access-token file and the status, and deletes `credential.next` last; killed
anywhere, it is simply run again. Without a `credential.next` it checks the kept
credential again, which is also how `--ends` is corrected. A refusal then counts
as one at a renewal: the command takes the lock, reads the files again as after
a `yes`, and writes the refusal down only where it would have written the
sign-in. The Hub and the dispatcher read the token file for each request, so
nothing restarts.

##### When a sign-in is refused or withdrawn

**Written down first.** As soon as a run knows that the credential was refused
or has passed its known end, that a check refuses the new token or that the
served projects have changed, it writes `refused`, the time and the reason into
`sign-in.json` and the status, synced, and only then takes the access-token file
away. A run that finds `refused` written and the access file still there, as
after a kill between the two, takes the file away first and asks Atlassian and
Jira nothing. The Hub or the dispatcher then sends Jira nothing more, except a
request already under way.

If `refused` cannot be written, as on a full disk, the access file is taken
away all the same; the next run then asks again and meets the same end or
refusal.

**A withdrawal** must hold without another answer from Atlassian, so
`--withdraw` takes the secrets away first. Under the lock, each step synced:

1. It replaces `sign-in.json` with one that names the account and the time of the
   withdrawal and holds no secret.
2. It removes `credential.next`, which no later run would.
3. It takes the access file away and writes the status.

If the new `sign-in.json` cannot be written, as on a full disk, or the old one
is damaged, the command removes what a write that was cut short left beside it,
and then `sign-in.json` itself, which needs no room. Then it goes on with steps
2 and 3 and ends with an error that says so and names the account's ID, if it
could be read. The operator gives that ID to the next `sign-in-jira` with
`--account`, since the machine no longer knows it.

| Killed | What then holds |
| --- | --- |
| Before `sign-in.json` is replaced or removed | Nothing is withdrawn, and the command has not said that it is. Run it again. |
| After that | No run asks anything any more, also once there is room. The next one takes the access file away. A `credential.next` may be left, which only `sign-in-jira` reads. Run the command again. |
| After `credential.next` is gone | No secret is left. The next run takes the access file away and writes the status. |

Run again, the command leaves a withdrawal that is written as it is and finishes
the rest. If it cannot remove a file either, it names the file, and only
revoking the credential ends it.

**One card in the Hub** says so at the same time and stays one card, however
often the renewal is refused again ([what the page shows](#what-the-page-shows)). The runs go on with the growing wait above.
If a later one passes every check, for example because a right was given back,
it hands its token on and the card closes. A sign-in whose projects changed,
that passed its known end or was withdrawn on the machine, waits for
`sign-in-jira`.

**If a file is stolen.** An access-token file gives its thief that holder's
rights in Jira until the token ends, an hour at most, and cannot be renewed.
`sign-in.json` or `credential.next` gives new tokens until the credential is
revoked or ends. The Hub's database and its backups hold neither. In each case
the operator, in this order: runs `sign-in-jira <configuration> --withdraw`,
which forgets the secret, takes the access file away and asks Atlassian nothing;
revokes that credential in Atlassian Administration, also when the command ended
with an error, which leaves the other holders' alone; and sets up a new one with
every check, as for the first time.
None of this ends the copy of a token that Atlassian has already given out. The
pages do not say when that stops, so count on up to an hour. To stop it sooner,
take the account's Jira role away until the hour is over; that stops every
holder on the site.

##### What the page shows

Everybody who may see one repository's health sees the source's cards, so they
name no account, site, project or reason. There are three, each with its own
alarm through Web Push and its own all-clear, so that one that stays open does
not hide the next:

- "The Jira sign-in that reads needs a person."
- "A Jira sign-in that writes needs a person."
- "A Jira credential ends within 30 days."

`renew-tokens` tells the Hub over the administration socket at each run which of
the three hold for the sign-ins of its machine, and nothing that names one. A
dispatcher on another machine reports its own as for a 3LO app.

The program and the Hub are installed separately, and either can be the older
one. So the program goes on sending today's one answer beside the three: whether
any sign-in needs a person. An older Hub takes only that one and raises its one
general card. An end within 30 days does not count for it, since a card that is
open for weeks would hide a refusal. A Hub that hears only that answer, from an
older program, shows the general card in place of the first two. When the Hub
refuses the report, the journal says so.

The details are for root on the machine. Step 5 leaves them in `status.json` and
the journal; `doctor` knows only the company sign-in so far. With step 8
`doctor <configuration>`, given the configuration of a sign-in, reads
`status.json`, sends nothing and prints the account, its kind, the last renewal,
the credential's end or "no end known", and one of the texts below. The status file gets `signIn`, `credentialEndsAt` and,
for a wait, what it waits for.

| When | `doctor` says | Card |
| --- | --- | --- |
| 30 days before the credential's end | "The Jira credential ends on" and the date | The third, open until a new credential is in |
| Refused by the exchange or introspection | "Jira refused the service account's credential", with the time | At once. It closes when a renewal comes through. |
| Refused by another check, or the projects have changed | "The Jira sign-in no longer passes its checks", with the check and the time | At once. It closes when a renewal or a setup comes through. |
| Withdrawn on the machine, or past the credential's known end | "The Jira sign-in was withdrawn", with the time, or "The Jira credential ended on" and the date | Until `sign-in-jira` comes through |
| Waiting without an answer | "Jira does not answer", since when | None. Once the token has ended, Health shows Jira's reads as failing. |
| Waiting for the allowance | "The Jira sign-in has used its requests for this hour" | Once the token has less than ten minutes left |
| The machine's own files stop it | "The Jira sign-in cannot be renewed", with the reason | At once, or as [above](#where-root-writes) for a dispatcher's folder |
| Signed in, but the token has less than ten minutes left | "Nothing renews the Jira sign-in", as when the timer is off or a lock does not end | Until a renewal comes through |

A timer that is off tells the Hub nothing, so the Hub also looks itself: when
the token it reads has less than ten minutes left and no run has told it
anything for ten minutes, it raises the first card. In an outage the runs go on
telling it, so none is raised.

What stops and what goes on then is the same as
[when consent ends](#keeping-the-sign-in).

##### What only a live site answers

| Not on Atlassian's pages | What is known, and what the code does until then |
| --- | --- |
| Can the account be an issue's assignee? | [Users report](https://community.atlassian.com/forums/Rovo-questions/How-to-assign-Jira-work-item-to-a-Service-account-using-Jira/qaq-p/3193028) that it can, by hand and by account ID, though automation rules do not offer it. Atlassian's own pages do not say. If a live site says no, step 6 is designed anew for such sites before it is built. |
| Does the history tell it from a person? | Jira's [API description](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/) gives a user the `accountType` `app` and the `appType` `service` for a service account; a change's author has only the `accountType`. So the Hub knows its own account by its ID, and never takes an `app` for a person. |
| Do the exchange and introspection name exactly the chosen scopes? | The page on the credential shows a `scope` in the exchange's answer, and introspection's page speaks of OAuth tokens in general. Anything else is refused. |
| Does `permissions/check` answer a token with step 3's scopes? | The [reference](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-permissions/#api-rest-api-3-permissions-check-post) names `read:jira-work`, or the granular `read:permission:jira`, but its [OpenAPI file](https://dac-static.atlassian.com/cloud/jira/platform/swagger-v3.v3.json) names no classic scope for it, only that granular one, in beta. The live test proves the answer before [step 8](#build-order) merges. If Jira refuses the check, setup refuses the sign-in and a renewal takes the token away, as at any refusal; a refused or missing answer never counts as a right. |
| Does `accessible-resources` list the site of such a token? | Atlassian describes it for 3LO apps only. An empty list or a refusal is refused, since then nothing shows at a renewal that the token reaches this site alone. If a live site gives no list, this way is not offered until the design names another proof. |
| Do access tokens end when their credential is revoked, or when a newer one is issued? | Not said. The code relies on neither: each holder has its own credential and replaces its token long before the end. |
| How soon does a role that is taken away stop a token already given out? | Not said. The live proof measures it. |
| Does a client credential end? | The page on creating one names no end, but the [administration API](https://developer.atlassian.com/cloud/admin/api-access/rest/api-group-service-account/) has an optional `expiresAt` for it. So `--ends` must be given, also as `none`. |
| Which words refuse a revoked credential? | Not said. The code does not depend on them: a 4xx but 408 and 429 is a refusal, whatever it says. |
| Which request limits count? | The [page on limits](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/) names 3LO apps and API tokens, not this. The Hub keeps its own budget and obeys a 429 as always. |
| Does the Free plan have service accounts? | [One page](https://support.atlassian.com/user-management/docs/understand-service-accounts/) gives every organization five free, and names Guard Standard and Enterprise as the plans they are for. They take no Jira seat. But a site on Jira's Free plan [cannot assign project roles or restrict permissions](https://support.atlassian.com/jira-cloud-administration/docs/permissions-and-issue-level-security-in-free-plans/), so expect the checks to refuse the account there. |

##### A scoped API token, only if its scopes can be read

It would serve an organization without centralized user management. It is built
only if a live site shows that introspection names such a token's scopes. The
administration API lists them too, but needs a key for the organization's
administration, which the Hub does not ask for. If introspection does not name
them, this kind is left out, since setup could not tell a token that reads from
one that writes, and such a site uses a 3LO app.

If it is built: `"signIn": "api-token"`, one line in `credential.next`, `--ends`
with a date at most 365 days off, the same command, checks, page and need. The
token is sent as `Bearer`. `renew-tokens` cannot renew it; every half hour it
asks the same checks, and takes the file away when one refuses. It puts a missing
token file back from `sign-in.json` only when the token has just passed them, and
never one that has ended, was refused or was withdrawn. Its file is worth more to
a thief, since it holds the credential itself: it works until it is revoked,
which can take
[up to 10 minutes](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/),
or ends.

#### Open before the first customer

Atlassian's 3LO page says today that apps which "instruct customers to create
individual 3LO apps don't comply" with its security requirements and
acceptable use policy, and asks for one app for all customers.
[Its guidance](https://www.atlassian.com/blog/developer/building-secure-and-scalable-integrations-our-guidance-for-third-party-apps)
adds that this holds whether an app is public or not, and that apps outside it
"may no longer be supported". It does not say how this applies to a program
that the customer runs on its own machine for its own site; another vendor's
[public question about that](https://community.developer.atlassian.com/t/clarification-on-oauth2-3lo-app-usage-for-saas-vs-on-premises-jira-cloud-integrations/95089)
had no answer on 2026-12-24.

One app for everybody does not fit as it stands: its secret would lie on every
customer's machine, or the maintainers would have to run a service that every
Hub signs in through.

So the 3LO way is built and proved on Jig's own site, with that site's own
apps. Before the first customer is told to create an app, a maintainer asks
Atlassian and records the answer here. If the answer is no, that customer uses
the service account. A Forge app would be a decision of its own.

### Webhooks

Polling needs none. A site with a public HTTPS address and a certificate that
[Atlassian's webhooks page](https://developer.atlassian.com/cloud/jira/platform/webhooks/)
accepts may add them later, in one of two forms:

| | Registered by an administrator | Registered by the 3LO app |
| --- | --- | --- |
| Ends | Does not say that it does | After 30 days, unless extended |
| Signed with | A secret of its own (`X-Hub-Signature`) | The app's client secret (a token in `Authorization`) |
| Needs | A Jira administrator, once, by hand | The scope `manage:jira-webhook`; at most five per app and account |

The administrator's form comes first. It asks for no wider scope, and the Hub
does not need the app's secret to check a delivery. If the app's form is built,
the renewing program extends it every day and registers it again when Jira no
longer lists it, since Jira ignores an unknown one without an error; the page
shows when it ends. Registering would be the Hub's side's first write on Jira,
so it needs an amendment of ADR-0016 first. For a private app Jira delivers only if the account that
registered it
[also owns the app](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-webhooks/),
as above.

Jira runs webhooks without a user's rights, so the filter names the served
projects, and a delivery for another project is dropped. A delivery can come
more than once (its `X-Atlassian-Webhook-Identifier` stays the same across
retries) or not at all. It only makes the Hub read the issue sooner; an ended
webhook costs time, never an issue.

## Build order

Each step is one pull request, but steps 5 and 8 are several. Without `sources.jira`, a running Hub
serves GitHub and Linear issues as before.

1. **Room for a third source in identity.** A source kind replaces the
   "GitHub, else Linear" tests; the tracker-assignment claim key includes
   the source instance, and leases and offers stored without it keep
   counting; the app accepts issue identifiers that are not UUIDs. An
   earlier release cannot read an offer stored with the new key, so the Hub
   stores the key without the instance until `sourceInstanceClaimKeys` is
   on. A later release turns it on, once the release to return to reads
   both keys. Two sources of one kind need it on. Proved by
   every GitHub and Linear suite passing unchanged, and by a fake third
   source carried through offer, lease and claim.
2. **Source kinds in the Hub's configuration.** The Hub reads its settings
   file, unchanged, as a list of typed sources; the scheduler picks each
   source's lister from its kind; the request type and transport admit
   REST beside GraphQL; the webhook verifier and routes are chosen by kind.
   Proved by the same suites unchanged, the install test, and a fake REST
   source that lists and reads.
3. **The pure Jira core moves under `packages/harness/src/shared`**
   (`tracker/jira/core`), with the credential, the quota store and the lock
   passed in; the harness keeps thin wrappers.
4. **The Hub reads Jira:** `sources.jira`, the reader, the `updated >=`
   lister with its cursor, the blocker, state and priority mappings, and a
   breaker on Jira's quota. It reads its access token from a file and does
   not know how the token got there.
5. **Sign-in with a 3LO app, and setup:** the consent command, the callback
   through the front, the renewal and its files on the Hub's and on a
   dispatcher's machine, the read-only setup check, source health with the
   ended sign-in, and the install step. Its parts:
   - Built: [the command, the setup check and the
     renewal](../packages/hub/README.md#signing-in-to-jira) on either machine.
     The operator names the account to a dispatcher's command.
   - Built: the callback on the Hub's machine. The front and the Hub pass the
     code to the command that registered its `state`. On a dispatcher's machine
     the operator still pastes the address.
   - A dispatcher's command registers its `state` over that dispatcher's
     connection, and gets the account ID from the Hub.
   - Built: on the Hub's machine a sign-in that ended or is refused shows on
     Health and raises an alarm through Web Push, and the renewals use the Hub's
     budget.
   - A dispatcher's report of its sign-in, the
     command that changes the account, and the install step.
6. **The dispatcher claims on Jira** (built), through the steps above, with race
   tests: a concurrent assignment, a lost answer, a transition Jira does
   not offer, and history that shows a write late.
7. **Write-back:** statuses on publication, the pull request comment and
   follow-ups.
8. **Sign-in with a service account,** [as above](#second-a-service-account):
   `sign-in-jira` with its checks, and the client credential in `renew-tokens`.
   Its tests run against the fake authorization server and must prove: every
   row of the renewal's table; a kill before and after each write and each
   removal; two processes at once; every refusal of the checks, at setup and at
   a renewal, with the access file gone and one card after the second; a
   changed list of projects; a link, a `..` or a directory on the way that
   another account may change, at each write; a withdrawal on a full disk; a
   withdrawal and a refusal while the operator is asked; a report between an older
   and a newer Hub and program, both ways; the number of requests in every
   row of [the table of costs](#the-calls-and-what-they-cost); one allowance for
   two sign-ins that run at once, with the Hub running and stopped; a record of
   calls that cannot be read, with nothing sent; a hold in
   each direction, with a time and without; and planted secrets that appear in
   no log, error or status file.
   - It stands on step 5's built part: the lock and the replacing of files, the
     requests of the setup check, the status file, the unit, the budget of the
     Hub and the fake server.
   - It does not wait for the rest of step 5: a dispatcher's report, the live
     proof of a 3LO app or
     [Atlassian's answer](#open-before-the-first-customer) about such apps.
   - It is built in [seven slices](#the-slices-of-step-8). The last one brings
     the command, without which no service account can sign in. It merges only
     after a live site has shown whether `permissions/check`
     answers its scopes ([above](#what-only-a-live-site-answers)).
   - A scoped API token is a pull request of its own, after the live proof.
9. **Webhooks,** the administrator's form, after steps 4 and 8.

Steps 1 to 3 were worth doing without Jira: they remove Linear-only
assumptions and carry no Jira risk.

| Step | Needs a sign-in to build | Starts |
| --- | --- | --- |
| 4 | No: a fake Jira and a token file | Built |
| 5 | No: a fake authorization server. Its live proof needs Jig's own site, the account and its apps | Now |
| 6, 7 | No: the fake Jira. Their live proof needs 5 | After 4, when a team on Jira has a start date |
| 8 | No: the same fake authorization server. Its live proof needs a service account | Now, before 9 |
| 9 | No: signed deliveries made by the test. Its live proof needs a public address | After 4 and 8 |

### The slices of step 8

Each is a pull request of at most 500 lines of product code, and each leaves a
working Hub. Slices 1, 2, 3, 6 and 7 also change a 3LO app's sign-in.

| Slice | Builds | Needs |
| --- | --- | --- |
| 1. Files | The look at the folder at every write, removal and lock; `refused` written down before the token goes when the projects have changed; a lock that needs no room | Step 5's built part |
| 2. Calls | `calls.sqlite`: the allowance of 240, one request at a time, closed when it cannot be read; the shared library's classes and ledger on the same file; `consent-jira` counted too | 1 |
| 3. Holds | The named time read by one function; root's holds in its record, for a 3LO app's renewal too, with the repetition of a lost exchange while Jira alone is held; the two files, on root's side and in the Hub's reader | 2 |
| 4. Checks | The exchange of a client credential and [every check of a new token](#what-every-new-token-must-pass), with the projects' IDs. Nothing calls it yet | 1 |
| 5. Renewal | `"signIn": "service-account"` in the configuration and in `sign-in.json`; the renewal, its waits, the known end | 2, 3, 4 |
| 6. Page | The three cards with their alarms, today's one answer beside them, the Hub's own look at its token's end, and `doctor` for both kinds | 5 |
| 7. Command | `sign-in-jira` with `--ends`, `--account` and `--withdraw`; the question about other servers, also in `consent-jira`; the operator's guide | 6 and the live site's answer |

**Testing without a team's Jira.** The adapter's fake transport, and a
small fake Jira server whose requests and answers are checked against
Atlassian's published OpenAPI description of the version 3 API, test every
step. A fake authorization server replaces refresh tokens as Atlassian does,
with the 10 minutes, so the renewal's table above is tested row by row. For
step 8 it also gives tokens for a client credential, answers introspection,
refuses at each of the checks, names other scopes or none, and
can lose an answer or give it late.
Before the first team, a Jira Cloud site of Jig's own, with one account made
for the Hub, a read app and a write app for each of two dispatchers, proves
what fakes cannot: the claim race, transitions, how soon history shows a
write, how far search lags, that a used refresh token is accepted again
within the 10 minutes, that a code with a wrong PKCE proof is refused,
and that a callback on a private address is accepted. It also shows what
Atlassian really sends where the renewal decides by it: the status and the word after a consent has ended, the scopes in both
token answers and in the site's entry, what `mypermissions` answers without a
project, the fields of each page of the project list, and how soon a role that
was taken away binds a token that is out. Jira's Free plan is enough for the
read app only: on it everybody with access to Jira administers every project
([Atlassian](https://support.atlassian.com/jira-cloud-administration/docs/what-is-the-free-jira-cloud-plan/)),
no role can be given, and the sign-in refuses a write app whose account
administers a project. So the write apps, on this site and on a customer's,
need a trial or a paid plan, and so does the proof about a role that was taken
away. The service account needs one too, also for reading, because the Free
plan cannot restrict an account's rights. The site then answers
[what Atlassian's pages leave open](#what-only-a-live-site-answers), and
the answers replace that table.

## Left out

- **Data Center,** for the reasons above.
- **A Forge app.** It would install once per site and need no secret from
  the customer, but costs a manifest, verification of its invocation token
  and an install flow. Revisit it when Jira teams stop being rare, a customer
  refuses to hand over a credential, or Atlassian's answer to
  [the open question](#open-before-the-first-customer) asks for one app for
  everybody.
- **A signed key instead of a client secret** (`private_key_jwt`) for the
  service account. Atlassian's administration API has it, but only for an
  organization that has it enabled. Revisit it when a customer forbids
  shared secrets.
- **Personal API tokens,** and a 3LO app consented to by somebody on the team.
  Both act as that person, and stop working when they leave.
- **Connect apps.** Atlassian no longer accepts new ones, and their support
  [ends on 2027-01-31](https://www.atlassian.com/blog/development/getting-ready-for-connect-end-of-support).
- **Webhooks in the first version** and code hosted outside GitHub.

## Review

Reviewed on 2026-12-24 by an independent session with fresh context, which
wrote neither the design nor its first step: the design at commit
`a46ff98712`, checked against the Jira adapter there and the pull request
that builds step 1.

Reviewed again on 2026-12-24 by an independent session with fresh context,
which did not write it: the two ways to sign in, the webhooks and the build
order at commit `26ebcd3d23`, checked against the renewal program, the front,
the Hub's routes and the Jira core there, and against Atlassian's 3LO page.
