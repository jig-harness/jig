# Merging from the dashboard

A person presses **Merge** in the hosted Hub's dashboard, and a trusted host
merges that pull request at exactly the commit the person saw. The Hub's
merge controls and requests use
[`OP-VIEW-16` to `OP-VIEW-18`](hub-protocol/catalog-identity-and-sources.md)
and [`OP-WORK-11`](hub-protocol/catalog-host-and-worker.md).

## What problem it solves

The dashboard shows which pull requests are ready, but a person has to open
each at the forge to merge it, wait for the others to catch up, and come back.
Missing are a button that merges what was shown, and a way to say "merge this
when it is ready" and walk away.

## Decisions of 2026-12-20

- **D24:** Build the merge button and the **Merge when ready** switch. The
  switch needs no confirmation on any device and expires after 7 days.
- **D25:** Merging from a phone works as on a computer. Changes to protected
  files require a computer until the Hub can verify a device unlock.
- **D26:** An installation with one host and one owner may opt in to sending
  merges with the publisher's existing GitHub identity.

## Decision of 2026-12-29

On the Hub, Merge is a tab of the Inbox and will be no page of its own, because a
pull request that is ready is one more thing that waits for a person
([ADR-0039](../docs/adr/ADR-0039-topic-membership-gives-access-and-only-a-person-answers.md),
[design](topics-and-decisions.md#in-the-dashboard)). The act, its words and its
checks stay as this page has them. The switch **Merge when ready** stands in
Work too, where pull requests that are not ready are found: in the details of an
open one, below Hold, Stop and Dispatch, with the words and reasons it has here.
Work has no **Merge** button. A ready pull request has a link to the place where
it is merged. The tab *Merges* has everything the page has, for
[the pull requests that wait for the person](dispatch-dashboard.md#merge-on-the-hub).
The page still stands. The menu, the notices and some links lead to it, until
they lead to the tab, as links to an Inbox item already do
([#5648](https://github.com/jig-harness/jig/issues/5648)).

## What the person sees

The [Relay prototype](prototypes/relay-dashboard/README.md#try-a-merge) decides
the layout, the words and the states: choose a pull request on the left, act on
the right. [Every code and its words](merge-from-dashboard-words.md) maps what
the Hub answers to them. This page decides codes, safety and limits.

| Control | Shown when | What it does |
| --- | --- | --- |
| **Merge** | the Hub's evidence says the pull request is ready at its head, and that head has passed a merge check or the repository asks for none | one confirmation, then merges |
| **Check and merge** | it is ready, but the policy asks for a [merge check](../GLOSSARY.md#merge-check) this head has not passed | one confirmation; an agent checks that head, and a pass merges without asking again |
| **Merge when ready** | it is not ready yet and the switch is allowed | a switch: merges once everything is in place, through any check the policy asks for, unless the wish ends first |

Ready means: required checks green, review threads resolved, required
approvals given, no conflict, not a draft, no [hold](../GLOSSARY.md), stop or
human gate. The controls reuse the Hub's readiness judgment
([#3983](https://github.com/jig-harness/jig/pull/3983)), including Jig's review
requirement, at the pull request head and the current tip of its base branch.
An optional failing check alone does not withhold readiness. The three
controls record the same thing, a [merge wish](../GLOSSARY.md#merge-wish),
with a different `mode`. At 1280 px:

```text
Suggested order                       │ Recommended first
  1  Migrate permissions   Ready      │ Migrate permissions  #201
  2  Scope team invites    Needs a    │ b3af109 → main · 4 files
                           check      │ Ready · Merge check passed.
Also tracking                         │ [ Merge ]
     Retry the export  Auto-merge on  │ ▸ Preview first
```

At 390 px the right side is a page of its own, with the same controls:

```text
 ← All pull requests
 Retry the export  #203
 d4e5f6a → main
 Auto-merge on
 Switched on by Kit until 27 Dec. Waiting for
 checks to finish and #201 to merge first.
 Merge when ready  ( On )
```

- **The switch** takes effect at once, on a computer and on a phone: the title
  and commit are beside it, and it can be switched off until the merge is sent.
- **After findings** the button stays away until there is a new commit. Pressing
  until an agent says yes is not a way to merge; GitHub still is.
- **A changed pull request.** On `stale-revision` the page reads again and shows
  what is there now. It never sends the press again by itself, also when only
  the evidence revision moved: the new state needs a new confirmation. Only a
  request that got no answer is repeated with its key.
- **Lift hold** sends `work.release`
  ([`OP-VIEW-11`](hub-protocol/catalog-identity-and-sources.md)), for a hold or
  stop the Hub recorded. It lifts the one that the request names and leaves any
  other in force. A request that names none lifts nothing. Any person with `work.read` and `work.operate` may lift it, whoever placed it. The Hub records who lifted it. A hold stays until a person
  lifts it. The merge wish stays ended. A hold label on GitHub is removed there.

**On a phone** a person merges as on a computer: the press is a request, the
owner's host judges everything again before it merges, and the phone holds no
GitHub credential. One exception: a change to protected paths needs a computer
until the [device unlock](#that-a-person-is-there) exists. The Hub answers
`needs-computer` to `merge.show` and refuses `merge.wish`. It judges the device
by the browser's own headers, which the front must pass on, and treats a device
it cannot tell as a phone. That is a guard against reading code on a small
screen, not proof: a phone that asks for the desktop site, a tablet that calls
itself a computer and a changed browser all pass. Screen width proves nothing
and decides only the layout.

## When "Merge when ready" ends

It keeps going when the new head is Jig's own. The proof is the Hub's record: a
`git.push` for this pull request that was consumed, named this head and is
settled as applied. A push only reserved or abandoned proves nothing, nor does
the commit's author, so "Update branch" pressed by a person is someone else's
push. While Jig's push is unsettled the switch waits (`jig-working`).

It ends, with the reason shown and nothing merged, when:

- a person switches it off, someone else pushes, a person requests changes, or a
  hold, stop or human gate arrives;
- the linked issue or the pull request closes, the pull request targets another
  branch or becomes a draft, or it now touches a protected path;
- the merge check finds problems, or gives no verdict twice;
- the repository's rules no longer allow it, or whoever asked may no longer
  merge;
- a required check fails or GitHub reports a conflict;
- 7 days pass, GitHub refuses the merge, or the Hub is restored from a backup.

Enable the switch per repository with `pull_requests.merge.when_ready: true`
in `.config/jig.yaml` on the pull request's base branch.

A single press (**Merge**, **Check and merge**) is for one commit: any new head
ends it, and so does one hour. A bot's change request is something to wait for,
not an end, and so is a human gate that was already there when the person
switched it on. Under a hold the switch is not on offer. Each fact and the end it
causes commit together, so no merge can slip between them.

**Protected paths** are the paths no class may delegate: all of
[ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)'s
exclusions. The Hub takes them from one list, the repository's
`pull_requests.merge.protected_paths` on the pull request's base branch, which for Jig names
the workflows, hooks, credential and provider files, merge code and
`plugin/hub/**` that ADR-0030 lists. Dashboard merges and the publisher share
one fixed list (`packages/protocol/src/protected-paths.ts`, described in
`plugin/CONFIGURATION.md` § Publishing): `.github/**`, `.config/**`, hook and
agent paths, and every `hooks/` folder except regular web source files below
`src/` or `app/`. The dashboard proves them regular from both trees and exempts
no renamed file. A check verifies that Jig's own list contains the exclusions named in ADR-0030. While the list cannot be read,
nothing merges.

On `hub-1.0`, regular Markdown under `packages/hub`, `packages/front` and
`packages/dispatcher` is excluded from the package-wide globs. The Hub
checks the file modes at the comparison's merge base and head. Renames,
unusual names and files with incomplete mode evidence keep their protection.

There the switch is unavailable. The button stays, with a second look: the
confirmation lists the paths and asks "I've read these files", and the request
repeats the list's digest. The page recomputes that digest from the paths it
shows, so a list cut short cannot be confirmed. With more than 50 such paths the
page cannot show them all, so there is no button. An incomplete file list is
missing evidence, so nothing merges.

## The request, and where the wish lives

| Command | Says | Answer |
| --- | --- | --- |
| `merge.wish` | pull request, mode, the head, base and evidence revision shown, an idempotency key | `request.recorded` |
| `merge.withdraw` | the wish, an idempotency key; no revision, so it never goes stale | `request.recorded` |
| `merge.show` | up to 50 items | button, switch, reasons, wish and last check for each; findings and protected paths in full for a single item |

The page asks `merge.show` again after each feed answer, at most 30 seconds
apart, for rows on screen with a live wish, and after its own commands. A stage
can change while the pull request does not.

The wish is one row per pull request in the Hub's work partition, at most one
live. It is an instruction, not a permission: every merge still needs its own effect.
- **Restart:** the log replays and the wish goes on.
- **Restore from a backup:** every wish ends as `hub-restored`. A backup may
  hold a wish the person has since withdrawn. Each wish stores the recovery
  epoch it was made in, a number each restore raises, and only the current
  epoch's wishes are live. The person switches it on again.
- **Withdrawal against sending:** both commit in the same partition. If the
  withdrawal is first, nothing is sent; if the merge is first, the person is
  told it is too late.

**Who may.** A new viewer capability, `work.merge`, granted on its own.
`work.operate` is not enough: someone trusted to stop work need not be
trusted to merge, and a grant that exists today must not gain merging. Either
capability may withdraw a wish. Only a person's dashboard session can make
one: command-line and tool tokens also say `principalKind: human`, so the
check is for the session, and service tokens never pass. The capability needs
the person's forge login on record, one for each repository owner where they
differ. Both are checked again before sending.

## How it merges

1. **Check**, when the policy asks. The Hub offers `merge.check` to a host. The
   agent answers and that attempt ends.
2. **Send.** The Hub offers `merge.send`, which starts no agent. The host's
   trusted publisher reads the pull request again, then reserves and consumes
   a dashboard-authorized merge effect pinned to the head the person saw, or
   a head the Hub has confirmed Jig
   pushed under a live switch. Before sending, the publisher must still match
   that head. Each consumed effect is sent at most once. A moved head,
   conflict or failed required check blocks the send. The wish follows the
   end rules above.
3. **Read again.** The publisher confirms the merge commit and settles the
   effect. A lost answer stays `verifying` until GitHub shows what happened;
   it is never sent twice. A result that contradicts the request pauses
   merging there and asks for a person. A confirmed forge refusal ends the
   switch. A preflight that sends nothing may try again with fresh evidence.
4. **Follow up.** The usual follow-up runs, as after any merge.

**Admission.** The publisher build defines a dashboard-authorized effect
contract on `effect.reserve`, `effect.consume` and `effect.reconcile`. The
Hub admits it only against a live wish, the requester's current authority,
the exact comparison and fresh readiness. A protected-path press requires
the current acknowledgement and the allowed device. Publisher identity
reuse requires the explicit opt-in and its one-host, one-owner limits.
[`merge.delegate`](hub-protocol/catalog-effects-and-extensions.md#op-eff-05--mergedelegate-v-1)
keeps ADR-0030's dedicated App and protected-path exclusions for delegated merges.

**Several at once.** One merge in flight per base branch: single presses
first, then the oldest wish. After each merge the next pull request is read
again against the new base. One that is not ready loses its turn and blocks
nobody; an unconfirmed merge does block its base. Where GitHub requires an
up-to-date branch, the publisher updates it, which is Jig's push and a new
head. The forge pins the head, not the base: a person merging at the forge in
the same second can still get in between, as today.

**Which identity.** The dedicated GitHub App ADR-0030 defines stays the
standard. On one host with one owner, the publisher's existing GitHub identity
may send the merges, by an explicit `merge.identity: "publisher"`:

| | Dedicated merge App | The publisher's identity |
| --- | --- | --- |
| Can write code and merge | two keys | one key |
| Merging can be revoked alone | yes | no, pushing stops too |
| GitHub's log tells merging from pushing | yes | no; with a person's token it names that person |
| GitHub's branch rules also hold it back | yes, checked at start | not when its account may bypass them |

The last row is the real loss: an owner's token often may bypass the rules. The
publisher then sends only when GitHub itself calls the pull request clean, and
the Hub's settings say that GitHub is no second guard here. Otherwise reuse adds
little risk: that key can already write code and so merge, and on one machine
both keys sit under one account. A second host, a second owner, or a second
person with `work.merge`, needs the dedicated App.

The check of the last row asks GitHub which rulesets apply to the base branch
and whether the App itself can bypass them. One must require a pull request, and
every check that GitHub requires must be in one of them. A branch without
rulesets needs classic protection that administrators cannot pass either. A
missing or unreadable rule is no guard, and the App then sends nothing.

**One merge credential per owner.** The dedicated App has one installation and
one token for each owner whose repositories the host serves, and an owner may
have an App of its own, as for publishing ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
Every request of a merge, the read after it included, carries the token of its
repository's owner and no other. An owner whose token is unusable gets no merge
from that host, and the other owners go on. The isolation proof covers every
merge token file: when an agent could reach one, the host sends no merge at all.

**Whose decision.** The Hub keeps who asked, when, the commit they saw, which
identity merged and the result. The merge commit carries
`Merge-requested-by: <forge login>` and the request's ID. The dashboard shows
the forge login too, never the sign-in name, which is often an email address.

## The merge check

- **Policy**, from the pull request's base branch: `pull_requests.merge.check` is `none`,
  `always` or `by-change` (only above a size, or on listed paths). Missing
  means `always`.
- **Reads** the diff, the merged result in a worktree, the issue's acceptance
  criteria, review threads and check results, all from a frozen snapshot and
  all as untrusted text. No network and no write credential.
- **Answers** `pass`, `block` or `unsure`, with findings. Only a pass merges.
  It adds to the required checks and replaces none.
- **Budget:** 15 minutes, one further run when no verdict came, five checks
  per pull request a day.
- **Never pushes a fix.** Its findings go to an ordinary drive round; that
  makes a new head, and a new head needs a new check.
- **Holds for** one head and one base. When the base moves, a pass stays good
  for 24 hours if the new base commits touch neither the pull request's files
  nor any file the agent says it relied on. Otherwise, or when either list is
  incomplete, it runs again.

## That a person is there

The first version asks for the person's own dashboard session, the `Origin` and
cross-site request checks every command has, and the title and short commit in
front of the person: in the confirmation, or beside the switch. That stops other sites, stale pages and tokens. It does not
prove a person is at the device, so a program that can use the session could
merge. Hence one condition: the Hub takes no wish until every host that runs
agents has shown that an agent can neither read the session nor reach the
dashboard as that person. What remains is a program the person runs outside
Jig, which can already use their forge login
([ADR-0023 v1.1](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)).

That needs a statement from each host, not the merge credentials. Two kinds of
host give it:

| | A host that sends merges | A host that only runs agents |
| --- | --- | --- |
| Settings | `merge` with the merge token files and the front's secret | `merge` with `"send": false`; a token file or the front's secret beside it is refused |
| What the probe proves unreachable from an agent | the dashboard's origin, the browser's state, the front's secret, each merge token file | the dashboard's origin and the browser's state |
| Report | a poll naming its repositories, with the digest of the front's current secret | a `report` naming no repository |
| Counts for | every host's isolation, and sending | every host's isolation only |

Both use the same probe, in the same kind of namespace as an agent. The Hub
keeps either proof 90 seconds, bound to the host's boot, generation and grant.
A host with no current proof turns merging off everywhere. A proof without
repositories never passes `reserve`, `consume`, `settle` by another host, or
`access-ended`, and no merge is offered to it. When no host sends, the
dashboard offers no merge and says the Hub is not set up to merge.

On either kind, `browserState` names the one directory that holds the private
state of every browser on this host with a dashboard session, or `"none"`
states that no browser on this host holds one. The
probe then proves only the origin. The digest shows that a sending host checked
the front's current secret. A host that says it sends nothing, or that no
browser is there, is trusted for that statement as it is for `isolated: true`.
Keeping every such browser's state under that directory, and every copy of
the front's secret off a host that sends nothing, is the operator's duty: the
probe proves nothing about a path it is not given.

A device unlock ([#3574](https://github.com/jig-harness/jig/issues/3574)) plugs
in at the confirmation, as a new optional field of `merge.wish`: a passkey
answer the Hub verifies, to a challenge bound to the wish's head and key. It is
what opens protected paths to a phone. Unlocking the browser's stored key alone
proves nothing to the Hub.

## Build order

What the Hub knows about readiness comes first
([#3562](https://github.com/jig-harness/jig/issues/3562)). Then `work.merge` and
the forge login; the wish and its three commands; sending, the
re-read and the isolation proof; **Merge** in the dashboard; the merge check
and **Check and merge**; **Merge when ready** and its endings; one at a time per
base branch (until then, one per repository).
The new capability, offered work and verdict widen closed lists that running
hosts and pages check strictly, so each ships to its reader first.

## Left out

Merging past a red check or a missing approval, which stays at the forge; a
command-line or tool verb, since agents use both; and the forge's own
auto-merge, which knows no hold, stop, human gate or merge check.
