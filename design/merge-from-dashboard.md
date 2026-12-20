# Merging from the dashboard

A person presses **Merge** in the hosted Hub's dashboard, and a trusted host
merges that pull request at exactly the commit the person saw. Nothing
here is built: the protocol has the messages
([`OP-VIEW-16` to `OP-VIEW-18`](hub-protocol/catalog-identity-and-sources.md),
[`OP-WORK-11`](hub-protocol/catalog-host-and-worker.md)) and no route serves them.

## What problem it solves

The dashboard shows which pull requests are ready, but a person has to open
each at the forge to merge it, wait for the others to catch up, and come back.
Missing are a button that merges what was shown, and a way to say "merge this
when it is ready" and walk away.

## What the person sees

Each pull request shows one button at most, and one switch.

| Control | Shown when | What it does |
| --- | --- | --- |
| **Merge** | the Hub's evidence says the pull request is ready at its head, and that head has passed a merge check or the repository asks for none | merges |
| **Check and merge** | it is ready, but the policy asks for a [merge check](../GLOSSARY.md#merge-check) this head has not passed | an agent checks that head; a pass merges, anything else shows its findings |
| **Merge when ready** | any time before the merge is sent | a switch: merges once everything is in place, through any check the policy asks for |

Ready means: required checks green, review threads resolved, required
approvals given, no conflict, not a draft, no [hold](../GLOSSARY.md), stop or
human gate. The three controls record the same thing, a
[merge wish](../GLOSSARY.md#merge-wish), with a different `mode`.

The [Relay prototype](prototypes/relay-dashboard/README.md#try-a-merge) shows
the layout and behaviour; its words and these agree. At 1280 px, a ready pull
request, its confirmation, and one that waits:

```text
 #201  Migrate permissions                       Ready
       b3af109 into main · Merge check passed.                  [ Merge ]
 ┌ Merge? ──────────────────────────────────────────────┐
 │ Migrate permissions · b3af109 into main · 4 files    │
 │                             [ Cancel ]  [ Merge ]    │
 └──────────────────────────────────────────────────────┘
 #203  Retry the export                          Auto-merge on
       d4e5f6a into main             Merge when ready ( on )
       Switched on by octocat, 14:05, until 27 Dec.
       Waiting for checks to finish and #201 to merge first.
```

At 390 px, buttons that merge are replaced (see [§ What only the owner can
decide](#what-only-the-owner-can-decide)); stopping a merge always works:

```text
 #203 Retry the export
 Auto-merge on · d4e5f6a into main
 Switched on by octocat, 14:05, until 27 Dec.
 Waiting for checks to finish and #201 …
 Merge when ready ( on )   [ Stop ]
 Use a computer to merge.
```

**Words for each stage:**

| Stage | What the row says |
| --- | --- |
| `waiting` | "Auto-merge on. Waiting for …"; for a single press "In line. Waiting for …" · **Cancel merge** |
| `checking` | "An agent is checking b3af109. If it passes, it merges automatically." · **Cancel check** |
| `sending` | "About to merge b3af109." · **Cancel merge** |
| `verifying` | "The merge may have been sent. Checking GitHub." No button |
| `needs-person` | "GitHub's answer does not match what Jig sent. Merging is paused for this repository." · link to the pull request |
| `merged` | "Merged. GitHub confirmed 9f8e7d6. Requested by octocat." |
| `ended` | "Nothing merged." with the reason below, and the controls on offer now |

**Waiting reasons**, in the order shown:

| Code | Words | Code | Words |
| --- | --- | --- | --- |
| `evidence` | fresh facts from GitHub | `behind-base` | an update from the base branch |
| `draft` | the draft to be marked ready | `dependency` | a pull request it depends on |
| `jig-working` | Jig to finish its change | `merge-check` | the merge check |
| `checks` | checks to finish | `earlier-merge` | another merge into this branch |
| `check-failed` | a failed check to be repaired | `host` | a host to be free |
| `threads` | review threads to be resolved | `hold` | the hold to be lifted |
| `approval` | an approval | `stop` | the stop to be lifted |
| `conflict` | a conflict to be resolved | `human-gate` | a person's decision |
| `changes-requested` | requested changes | | |

**Refusals at the press.** Nothing was recorded; the page says why:

| Code | Words |
| --- | --- |
| `stale-revision` | "This pull request changed. Look again." The page reads again first and, when title, commit, base and button are unchanged, sends a new request with a new key without asking |
| `effect-forbidden` | "This repository does not allow that merge from here." |
| `exclusivity-held` | "octocat already asked to merge this." |
| `already-consumed` (on Cancel) | "Too late to cancel: the merge was sent." |
| `work-stopped` | "This work is stopped. Lift the stop first." |
| `outside-scope`, `grant-stale` | "You can no longer merge here." |
| any other | "The Hub could not take this. Nothing was merged." · **Try again**. With no answer at all: "Checking whether the Hub got this", and the same request again with the same key |

## When "Merge when ready" ends

It keeps going when the new head is Jig's own. The proof is the Hub's record: a
`git.push` for this pull request that was consumed, named this head and is
settled as applied. A push only reserved or abandoned proves nothing, nor does
the commit's author, so "Update branch" pressed by a person is someone else's
push. While Jig's push is unsettled the switch waits (`jig-working`).

It ends, with the reason shown and nothing merged, when:

| Reason | What happened | Reason | What happened |
| --- | --- | --- | --- |
| `withdrawn` | a person switched it off | `base-changed` | it targets another branch |
| `pushed-by-other` | someone else pushed | `made-draft` | a person made it a draft |
| `changes-requested` | a person requested changes | `protected-paths` | it now touches a protected path |
| `hold`, `stop`, `human-gate` | one of them arrived | `policy-changed` | the repository no longer allows it |
| `issue-closed` | the linked issue closed | `access-ended` | whoever asked may no longer merge |
| `pull-closed` | closed or merged elsewhere | `time-limit` | 7 days passed |
| `check-blocked` | the merge check said no | `forge-refused` | GitHub refused three times |
| `check-unfinished` | two checks gave no verdict | `hub-restored` | the Hub came back from a backup |

A single press (**Merge**, **Check and merge**) is for one commit: any new head
ends it (`head-moved`), and so does one hour. A bot's change request is
something to wait for, not an end, and so is a hold or human gate that was
already there when the person switched it on. Each fact and the end it causes commit
together, so no merge can slip between them.

**Protected paths** are
[ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)'s
exclusions: the repository's `protected_paths`, and always `.github/**`,
`.config/**` and `CODEOWNERS`. There the switch is unavailable. The button
stays, with a second look: the confirmation lists the paths and asks "I have
read these files", and the request repeats the list's digest. With more than 50
such paths the page cannot show them all: no button, and "Too many protected
files to show here. Merge at GitHub." An incomplete file list is missing
evidence, so nothing merges.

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
the person's forge login on record. Both are checked again before sending.

## How it merges

1. **Check**, when the policy asks. The Hub offers `merge.check` to a host. The
   agent answers and that attempt ends.
2. **Send.** The Hub offers `merge.send`, which starts no agent. The host's
   trusted publisher reads the pull request again, then reserves and consumes
   `pr.merge` ([`OP-EFF-05`](hub-protocol/catalog-effects-and-extensions.md)),
   pinned to the head. A moved head, conflict or red check refuses and the
   wish goes back to waiting, or ends if it was a single press.
3. **Read again.** The publisher confirms the merge commit and settles the
   effect. A lost answer stays `verifying` until GitHub shows what happened;
   it is never sent twice. A result that contradicts the request pauses
   merging there and asks for a person.
4. **Follow up.** The usual follow-up runs, as after any merge.

**Several at once.** One merge in flight per base branch: single presses
first, then the oldest wish. After each merge the next pull request is read
again against the new base. One that is not ready loses its turn and blocks
nobody; an unconfirmed merge does block its base. Where GitHub requires an
up-to-date branch, the publisher updates it, which is Jig's push and a new
head. The forge pins the head, not the base: a person merging at the forge in
the same second can still get in between, as today.

**Which identity.** The dedicated GitHub App ADR-0030 defines stays the
standard. A small installation may reuse the publisher's own App, by an
explicit `merge.identity: "publisher"`:

| | Dedicated merge App | Publisher's App | A person's token |
| --- | --- | --- | --- |
| Can write code and merge | two keys | one key | one key |
| Merges can be revoked alone | yes | no, pushing stops too | no |
| GitHub's log tells merging from pushing | yes | no | no, and it names the person |
| Branch rules hold | yes, checked at start | yes, checked at start | not for an administrator |
| Allowed | always | one host and one owner | never |

Reuse adds little risk there: that App can already write code and so merge,
and on one machine both keys sit under one account. Lost are a separate log
and a separate off switch. A second host, or a second person with
`work.merge`, needs the dedicated App.

**Whose decision.** The Hub keeps who asked, when, the commit they saw, which
identity merged and the result. The merge commit carries
`Merge-requested-by: <forge login>` and the request's ID. The dashboard shows
the forge login too, never the sign-in name, which is often an email address.

## The merge check

- **Policy**, from the default branch: `pull_requests.merge.check` is `none`,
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
cross-site request checks every command has, and a confirmation with the title
and short commit. That stops other sites, stale pages and tokens. It does not
prove a person is at the device, so a program that can use the session could
merge. Hence one condition: the Hub takes no wish until every host that runs
agents has shown that an agent can neither read the session nor reach the
dashboard as that person. What remains is a program the person runs outside
Jig, which can already use their forge login
([ADR-0023 v1.1](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md)).

A device unlock ([#3574](https://github.com/jig-harness/jig/issues/3574)) plugs
in at the confirmation, as a new optional field of `merge.wish`: a passkey
answer the Hub verifies, to a challenge bound to the wish's head and key.
Unlocking the browser's stored key alone proves nothing to the Hub.

## What only the owner can decide

1. **Merging on a phone.**
   [ADR-0023](../docs/adr/ADR-0023-browser-actions-use-a-local-unlock.md) says
   never. Until it is amended, a phone shows the state, **Switch off** and
   **Stop**. Recommended: keep it so until the device unlock exists.
2. **The publisher's App as merge identity** for one host and one owner.
   Recommended: yes, as the opt-in above.

## Build order

`work.merge` and the forge login; the wish and its three commands; sending, the
re-read and the isolation proof; **Merge** in the dashboard; the merge check
and **Check and merge**; **Merge when ready** and its endings; one at a time per
base branch (until then, one per repository).
The new capability, offered work and verdict widen closed lists that running
hosts and pages check strictly, so each ships to its reader first.

## Left out

Merging past a red check or a missing approval, which stays at the forge; a
command-line or tool verb, since agents use both; and the forge's own
auto-merge, which knows no hold, stop, human gate or merge check.
