# Jira Cloud as a source of the hosted Hub: design

**What problem this solves.** The hosted Hub reads issues from GitHub,
Linear and Jira Cloud, and starts work on those of GitHub and Linear only. A team that tracks its work in Jira Cloud cannot have the Hub
pick up its issues, claim them and report back on them. The skills and the
local dispatcher already have a Jira Cloud adapter, but the Hub and its
dispatcher cannot use it. With this built, a team keeps its code on GitHub
and its issues in Jira Cloud, and the Hub serves those issues as it serves
Linear's.

This is the design of [plan.md](plan.md) item 65. Steps 1 to 4 of its
[build order](#build-order) are built, and of step 5 the consent, the callback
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
calls](outbound-calls.md) until the Hub reads Jira's quota headers. Jira's
"is blocked by" links become the Hub's blockers, and its status categories
and priorities map to the Hub's normalized states and priorities.

Webhooks come after the first version and only shorten the wait
([Webhooks](#webhooks)); polling stays as the sweep that finds what they miss.

### Starting

Work on a served project starts as it does on Linear: from the pickup label,
or from a person's assignment to the served identity that the issue's
history attributes to that person. The served identity is the account made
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

1. **The Hub's lease is the lock.** The Hub grants one exclusive
   tracker-assignment lease per issue; the source instance joins its key.
2. **The dispatcher reads the issue by key before it claims,** never by
   search, and refuses when the issue is in progress or assigned to
   someone else.
3. **The dispatcher writes the claim:** it records the intent in its effect
   ledger, then sets the assignee, moves the issue to its in-progress
   status and adds a marker comment naming the lease.
   For an issue a person assigned to the served identity, the assignee is
   already set, and the dispatcher writes only the status and the marker.
4. **It checks the claim in the issue's history,** looking only at changes
   made since it recorded the intent. For a label pickup: exactly one
   change of assignee, from nobody to ours, made by the Hub's own account.
   For an assignment pickup: no change of assignee since the intent, and
   the newest change before it made by a person (the start rule above).
   This is the proof the Linear claim already uses. A Jig claim marker
   naming another lease, or a change of assignee or status made by an
   account that is neither the Hub's own nor a person's, stops the
   project until the operator confirms again that nothing else serves it.
   Another server that works with a person's credential and writes no
   marker looks like that person's own edit; against it only the
   operator's confirmation guards.
5. **A failed claim takes back only what is still its own.** Each write
   (assignee, status, marker) is an entry in the effect ledger. When the
   proof fails or Jira refuses the transition, the dispatcher undoes each
   write only while the issue's history shows no later change to that
   field, and puts back a replaced assignee on the same condition. Anything
   it cannot undo safely it leaves as it is and raises as a need for a
   person. Jira has no conditional write, so an undo could otherwise
   overwrite a newer change.
6. **A lost answer is settled from history** on the next pass, so an
   uncertain write is not made twice. An issue in progress with the marker
   of the Hub's own live lease is the dispatcher's, not someone else's.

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
change it makes as the Hub's.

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
or administering, and an account that may is refused. `offline_access` is what makes Atlassian give a refresh
token. No `manage:` scope is asked for. A scope added later needs a new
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
its credentials instead. `change-jira-account` does it for one app. Nothing
claims a Jira issue yet, so the check for an open claim or write comes with the
claims.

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
change. The setting names only the account that may read the access token. That
file belongs to the reader, who cannot write to the folder; the others belong to
root and nobody else reads them.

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
| The new token has other scopes or names none, or does not pass a check | The new refresh token is kept, and the reader's token is taken away. The next try comes after one minute, then two, four and so on up to an hour. The Hub shows what to correct. |
| A page of the project list contradicts itself, as a last page that names a next one | The list counts as unreadable, which a check refuses. |
| Atlassian or Jira answers a check with 429 or 5xx, or not at all | Nothing is known against the account: the reader keeps the token that passed, and the runs go on as in an outage. |
| The Hub's budget is spent | Nothing is sent and no attempt is noted. The next hour's first run goes on. |
| The sign-in file is damaged | Nothing is sent. The operator removes it and consents again, naming the same account, so that no other can take its place. |
| Somebody copies the files to a second machine | Both would renew, and Atlassian would end the sign-in for both. Moving is allowed, copying is not, and a rehearsal of a restore leaves these files out. |
| Atlassian refuses with `invalid_grant` | Under the lock, the sign-in has ended. The program stops trying, records it and takes the reader's token away. Only 400, 401 or 403 with that word ends it (Atlassian's page names 403); any other status, as 429, is an outage. |
| Atlassian refuses the renewal for another reason, as after a wrong client secret | The sign-in is kept and the reader's token taken away. The tries wait longer and longer, as after a failed check. |

The files are private to the account that runs the renewal, the access-token
file to its reader. No token, code or secret is ever in a log, an error or an
export.

**When consent ends.** It ends when the account revokes it, an administrator
uninstalls the app, the account's password changes, or nothing renewed for 90
days (3LO page). A
[password policy that expires passwords](https://support.atlassian.com/security-and-access-policies/docs/manage-your-password-policy/)
therefore ends it each time; exempt the account or plan the consent. Then:

- The page's source row turns to "Jira sign-in ended" and says since when, for
  which site and account, when Jira was last read, and the one command that
  asks for consent again. It raises a need for the operator once, not at every
  attempt. An outage reads "Jira does not answer" instead and asks nothing.
- The Hub offers nothing new from that site, and keeps what it shows marked as
  old. Without the write app's consent the dispatcher claims nothing new.
- Work under way goes on and its pull request is published on GitHub. Its
  writes to Jira wait in the effect ledger and are settled from the issue's
  history after the new consent, as after any lost answer.
- After consent by the same account, reading goes on from the stored cursor
  and the sweep runs once.

While all is well the row names the account, the day of consent and the last
renewal.

#### Second: a service account

A service account belongs to no person, never signs in through a browser and
has no refresh token, so there is no consent to give or to lose. It signs in
with an
[OAuth 2.0 client credential](https://support.atlassian.com/user-management/docs/create-oauth-2-0-credential-for-service-accounts/),
whose access token lasts 60 minutes, or with a
[scoped API token](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/),
which lasts at most 365 days. It carries one credential for the Hub and one
for each dispatcher.

- **The client credential** is renewed by the same program: the same unit,
  lock, half of the token's life, deadline and replacement of the access-token
  file. Each renewal only exchanges the client id and secret again, so a lost
  answer costs nothing and the next run asks anew. A refused secret shows on
  the page as "Jira refused the service account's credential", with the time.
- **The scoped token** cannot be renewed by a program. The operator gives its
  end when they hand it over, and it goes into the access-token file with that
  end. The page names the date, and raises a need for the operator 30 days
  before it. A new token replaces the file through the same command and checks,
  without a restart.

An organization has
[five service accounts free](https://support.atlassian.com/user-management/docs/understand-service-accounts/);
more need Atlassian Guard, and the OAuth credential needs the organization's
centralized user management. The checks at setup are the same: it refuses
an account that can administer the site or reach a project the Hub does not
serve, and a Hub credential whose scopes include a write or cannot be read.
Whether a scoped API token reports its scopes is part of the live proof below.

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

Each step is one pull request. Without `sources.jira`, a running Hub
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
   - The page's row while all is well, a dispatcher's report of its sign-in, the
     command that changes the account, and the install step. The row needs
     step 4.
6. **The dispatcher claims on Jira,** through the steps above, with race
   tests: a concurrent assignment, a lost answer, a transition Jira does
   not offer, and history that shows a write late.
7. **Write-back:** statuses on publication, the pull request comment and
   follow-ups.
8. **Sign-in with a service account:** the client-credential exchange or a
   scoped token, into the same access-token file and through the same checks.

Steps 1 to 3 were worth doing without Jira: they remove Linear-only
assumptions and carry no Jira risk.

| Step | Needs a sign-in to build | Starts |
| --- | --- | --- |
| 4 | No: a fake Jira and a token file | Now |
| 5 | No: a fake authorization server. Its live proof needs Jig's own site, the account and its apps | Now |
| 6, 7 | No: the fake Jira. Their live proof needs 5 | After 4, when a team on Jira has a start date |
| 8 | No: the same fake authorization server. Its live proof needs a service account | After 5 |

**Testing without a team's Jira.** The adapter's fake transport, and a
small fake Jira server whose requests and answers are checked against
Atlassian's published OpenAPI description of the version 3 API, test every
step. A fake authorization server replaces refresh tokens as Atlassian does,
with the 10 minutes, so the renewal's table above is tested row by row.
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
read app only: on it everybody with access to Jira administers every project,
no role can be given, and the sign-in refuses a write app whose account
administers a project. So the write apps, on this site and on a customer's,
need a trial or a paid plan, and so does the proof about a role that was taken
away. For the service account it proves
whether one can be assigned issues, whether the issue's history tells it from
a person, and whether each kind of credential reports its scopes. Atlassian's
pages do not say whether the Free plan offers service accounts or whether one
can be an assignee.

## Left out

- **Data Center,** for the reasons above.
- **A Forge app.** It would install once per site and need no secret from
  the customer, but costs a manifest, verification of its invocation token
  and an install flow. Revisit it when Jira teams stop being rare, a customer
  refuses to hand over a credential, or Atlassian's answer to
  [the open question](#open-before-the-first-customer) asks for one app for
  everybody.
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
