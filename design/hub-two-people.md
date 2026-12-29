# Two people on one repository: acceptance scenarios

**What problem this solves.** Two developers share one repository and the
machines that work on it. Each wants to see their own work, neither may see or
do more than they were given, and nobody's account may be billed for the
other's work without their word. The parts that decide this are built or
planned in different places. This document says, as scenarios that can be
checked, what must hold when they come together, what the hosted
[Hub](../GLOSSARY.md#hub-instance) already does, and which issue builds each
part that is missing.

This is step T1 of the work on teams
([#3809](https://github.com/jig-harness/jig/issues/3809), under
[plan item 63](plan.md)). Steps T2
([#5040](https://github.com/jig-harness/jig/issues/5040)) and T3
([#3849](https://github.com/jig-harness/jig/issues/3849)) build on it. It
starts from the company sign-in of
[hub-enterprise-auth.md](hub-enterprise-auth.md#the-hosted-hub-what-is-live-and-company-sign-in-first)
and makes the first step of [post-hub-policy.md](post-hub-policy.md#build-order)
concrete. It changes no decision record. The maintainers' choices stand under
[What the maintainers decided](#what-the-maintainers-decided). Where the text
rests on one, it names it. Agents get [an API](#the-api-for-agents) to all of
this, and can set up teams with it.

## The cast

- **Alice** and **Bob**, two developers. Both may read and operate
  `acme/app`. Alice may also read `acme/site`, and Bob may not. Only Alice may
  merge in `acme/app`.
- **North** and **South**, two shared Linux machines, each with a dispatcher
  enrolled as a [host](hub-hosts-as-capacity.md). Neither belongs to a person.
- **Carol**, the administrator. She has the Hub's command line.

### Things that are not the same

A mistake here usually comes from taking one of these for another. Each can
change while the others stay as they are.

| Thing | What it answers | Where the Hub has it | What it never does |
| --- | --- | --- | --- |
| **Person** | Who is asking? | `principalId` of `LiveViewerGrant` ([`ports.ts`](../packages/hub/src/core/viewer/ports.ts)), in the namespace `front:` or `oidc:` | Give access by itself |
| **Grant** | What may they see and do, and where? | `parts`: the person's own terms, and one part for each mapped group of the session. Asked as (repository, capability) pairs through [`access.ts`](../packages/hub/src/core/viewer/access.ts) | Name a payer, or lend one part's capability to another part's repository |
| **Working set** | Which of the repositories they may see do they want to see now? | Not kept. The page has a repository filter, `repoIds` | Widen a grant |
| **Publisher** | Under which name does a push or a pull request appear? | The host's publisher configuration, the same whoever asked. A merge is asked for under the person's own login, `forgeLogin` or `forgeLogins` | Say who asked for the work, or who pays |
| **Execution account** | Whose sign-in does the agent run under? | The host's runner: its `signIn`, and `account.name` as its public name | Follow from repository access, or from owning a host |
| **Payer** | Who gets the bill? | Only as a name over account names in the Hub's settings. It is whoever owns the execution account; a metered account has a daily cap at the Hub | Become somebody else without that payer's word. Until the administrator names the payer, a failover can change it (D5) |

The **assignee** of an issue or pull request is none of these. It is a fact
that the tracker states. It decides whose **My work** shows the item.

## Rules the scenarios rest on

1. **A name typed by an administrator is that administrator's word, not
   proof.** Carol states Alice's tracker accounts (`workIdentities`) and GitHub
   login in the grant. A wrong tracker account only puts rows into the wrong My
   work, within what the viewer may read anyway. A wrong GitHub login does
   more: a merge through the publisher checks that this login may write, and
   records it as the one who asked. So Carol confirms each login with its owner
   before she grants `work.merge`, until [#3585](https://github.com/jig-harness/jig/issues/3585) proves it. Nothing spends a
   person's own account on a typed name.
2. **Assigning an issue to a person starts nothing and spends nothing of
   theirs.** On shared accounts, work starts by the pickup label, in the order
   of the declared priorities, or by the dispatch of any person with
   `work.read` and `work.operate` on the repository. *Whether* anybody has an issue can matter:
   an assigned bug has its own place in the order, and a Linear issue that
   somebody has is not picked up. *Who* has it does not. On a person's own
   account, only what that person started runs (choice 5).
3. **A reassignment stops work only while it can still be stopped cleanly, or
   when it takes the issue away from the Hub.** The
   [table below](#reassignment) has each moment. Work on one person's own
   account follows a stricter rule: it stops when the assignment leaves that
   person, because their consent covered their own work (choice 4).
4. **Silence is not an answer.** An assignee that no complete read stated is
   unknown. Only a stated empty list is unassigned, and only that lets Linear
   work start. In My work both look the same: work the Hub has whose assignee it
   does not know is shown to everyone who may read it, never to a guessed person.
5. **What a viewer may not see, they may not count.** A total, a filter, a
   wait or an error says no more than the rows do.

## Scenarios

The state of each scenario is one of these:

- **Holds:** a test on `main` proves it. The table names the test's file.
- **By design:** it follows from how the Hub is built or set up. No test shows
  it.
- **Seen:** a trial run on `main` of 2026-12-24 (`c1db56a390`) showed it, and no
  test keeps it.
- **Partly:** the Hub does some of it. The table says what is missing.
- **Open:** nothing does it yet. The last column names the issue that does.

File names without a folder are in `tools/packages/`.

### A. Signing in, and what each person sees

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| A1 | Alice signs in with the company's provider, and later signs out. | A session of at most 12 hours. After sign-out the session is refused, a prepared request is not stored, and the page keeps nothing on the device. | Partly. The Hub's side holds: the sign-in (`hub-oidc-sign-in.test.ts`), the session's life (`hub-viewer-sessions.test.ts`) and what the page keeps (`live-viewer-kept.test.ts` in `packages/app/src/__tests__/`). The front passes no sign-in on yet. | [#5037](https://github.com/jig-harness/jig/issues/5037) (O5) |
| A2 | Bob signs in on the browser Alice just used, with a second tab still open. | Bob never sees a row of `acme/site`, also not from what the device kept. The old tab empties when Alice signs out. | Holds for the page (`live-viewer-kept.test.ts` and `signed-out-elsewhere.test.ts`, both in `packages/app/src/__tests__/`). A provider sign-in ends the session the browser carried (`hub-oidc-sign-in.test.ts`). To be repeated with two people through the front. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A3 | Bob asks for `acme/site`: in a list, a search, a total, by its exact work ID, through the command line and through MCP. | Each answer is the same as for work that does not exist. | Holds, for every mounted viewer route (`hub-viewer-disclosure.test.ts`, `hub-work-list.test.ts`). With two provider identities: O6. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A4 | Alice is in one group that reads `acme/site` and in another that operates `acme/app`. | She cannot operate `acme/site`. | Holds (`hub-oidc-access.test.ts`, `hub-oidc-reads.test.ts`). | — |
| A5 | Alice uses one GitHub login for `acme` and another for `acme-labs`. | A merge is asked for and recorded under the login of the repository's owner. An owner without a login has none. | Holds, for logins Carol typed (`hub-merge-grant.test.ts`). | — |
| A6 | Alice links a second GitHub identity or a tracker account herself. | The Hub accepts it only with proof from that provider. The same account cannot be linked to two people. Unlinking takes effect at once. | Open. Today Carol types the accounts, unproved. Two grants may name the same account. | [#3585](https://github.com/jig-harness/jig/issues/3585), with its verified GitHub login |
| A7 | Alice opens her repository picker. | It offers every repository she may read and no other. She picks `acme/app`; lists and totals then follow the choice. An empty choice shows nothing. A repository she may no longer read is not shown, whatever she chose. | Holds (`hub-working-set.test.ts`, `dashboard-repo-choice-browser.test.ts`). | — |
| A8 | Each repository in the picker shows an image. | The configured icon, or the one at a usual place in the repository. Without one, a mark made from the repository's name, always the same (choice 1). Bob's replies carry no icon of `acme/site`, and his browser asks no outside server for one. | Holds (`hub-repo-icon.test.ts`, `repo.test.ts` in `packages/app/src/__tests__/`). | — |
| A9 | Carol takes `acme/app` from Bob while his page waits for changes. | The waiting request ends without a row of `acme/app`, the page is told to start over, and the next answers do not know the repository. | Holds (`hub-viewer-server.test.ts`, `hub-viewer-feed.test.ts`). | — |
| A10 | Carol revokes Bob during a watch. He signs in again; his group still maps to `acme/app`. | The watch ends, his tokens end, and the sign-in is refused until Carol allows him. | Holds below the sign-in route (`hub-oidc-access.test.ts`). Through the route: O6. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A11 | Alice dispatched work as `front:alice` and now signs in through the provider. | The Hub sees two people. What the first one dispatched is in the second one's My work only if it is assigned to her. The administrator revokes both names to end her access. | By design. The warning of `doctor` is not built. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A12 | Carol gives Bob `work.merge` and types Alice's GitHub login by mistake. | The merge is refused, because Bob never proved that login. | Open. Today the merge goes ahead if Alice may write there, and names her as the one who asked. | [#3585](https://github.com/jig-harness/jig/issues/3585) |

### B. Whose work it is

**My work** is "Mine" in the page. The Hub works it out
([`work-groups.ts`](../packages/hub/src/storage/work-groups.ts)) from the
stated accounts of the grant.

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| B1 | An issue is assigned to Alice, another to Bob. | Each sees their own in My work. Everyone adds whatever the Hub itself has: work it runs, offered or holds in its queue. An idle issue of Alice's is not in Bob's list; his search finds it. | Holds (`hub-work-list.test.ts`, `hub-work-group-truth.test.ts`). | — |
| B2 | A pull request is written by the publisher, assigned to Bob, with Alice as requested reviewer. | It is in Bob's My work. Being a requested reviewer does not put it into Alice's. | Holds for the assignee (`hub-work-list.test.ts`). Seen for the reviewer. | [Acceptance run](#the-acceptance-run), step 2 |
| B3 | A pull request Alice wrote herself, assigned to nobody. | It is in her My work, as its author. The author is never recorded as its assignee. | Holds (`hub-work-list.test.ts`). | — |
| B4 | The Hub started an issue by its label, and nobody is assigned to it. | It is in both people's My work, so nobody overlooks it. If Alice dispatched it, it is in hers only. Before the Hub has it, it is in nobody's. | Seen. | [Acceptance run](#the-acceptance-run), step 2 |
| B5 | An issue has two assignees, Alice and Bob. | It is in both people's My work. The Hub states no single assignee for it. | Holds for one of the two (`hub-active-dashboard.test.ts`) and for the missing single assignee (`hub-source-facts.test.ts`). Seen for both at once. | [Acceptance run](#the-acceptance-run), step 2 |
| B6 | A read of the issue fails, or leaves the assignees out. | The Hub keeps what the last read stated, and calls the field unknown when none did. It never fills in the author. | Holds for the kept value (`hub-source-facts.test.ts`, `hub-tracker-assignees.test.ts`). By design for the author: a separate field. | — |
| B7 | A webhook about an assignment is lost, or an older one arrives late. | The periodic reads find the new assignee. They are due every five minutes for open GitHub issues and every hour for pull requests. It can take more than one: a pass reads a bounded number of changed items, and a rate limit or an outage delays it. The older one changes nothing. | Holds for lost and late deliveries in general (`hub-live-state.test.ts`, `hub-webhook-intake.test.ts`). No test loses an assignment. | [Acceptance run](#the-acceptance-run), step 2 |
| B8 | Alice and Bob dispatch the same issue at the same moment, while the Hub would pick it up by its label. | One offer, one claim, one attempt, also after a restart. | Holds for Linear (`hub-linear-dispatch.test.ts`). GitHub issues share the same offer and claim. | — |
| B9 | North and South both have room for one issue. North dies while it works. | One host gets it. South gets it only after North's lease has ended. | Holds (`hub-several-hosts.test.ts`). | — |
| B10 | Alice and Bob answer the same question of an agent at the same moment, differently. | One answer counts. The other person is told that it was already decided. | Holds (`hub-question.test.ts`). | — |
| B11 | Bob's grant names no account of his at all. | His My work shows what Everyone shows, within his grant. The administrator names his accounts to narrow it. | Seen. | [Acceptance run](#the-acceptance-run), step 2 |
| B12 | An issue has an open pull request that says it closes the issue. Alice works on the pull request, Bob dispatches the issue. | No second attempt starts on the issue while that pull request is open. | By design: a claim is refused while a linked pull request is open (`packages/hub/src/storage/linked-pulls.ts`). | [Acceptance run](#the-acceptance-run), step 3 |

#### Reassignment

An issue moves from Alice to Bob while the Hub deals with it.

| When | Shared account (today) | One person's own account (when such a route exists) |
| --- | --- | --- |
| Before an offer | The item changes My work. Who has it does not decide whether it starts. A Linear issue that somebody has is not picked up. | Nothing starts. Bob starts it himself if he wants it on his account |
| Offered, not claimed | The offer rested on the earlier facts, so its claim is refused. The Hub judges the issue again. On GitHub it may make one new offer; on Linear the issue waits until nobody has it. | The offer ends. Nothing starts for Alice |
| Claimed, the agent has not started | The attempt ends, unless the change is the claim's own write. | The attempt ends, and its reservation is given back |
| The agent works, or its result waits | The agent is not interrupted, and nothing else is started or written for it on the old facts. Once it has proposed its result, that is still published, once, under the publisher: the assignee is one of the facts a person may sort meanwhile. If the claim itself assigned the issue, taking it away stops the result. | No further launch and no publication. What was already spent stays with Alice. Bob's attempt is a new one, on his own route |
| A push or pull request may have been sent, without an answer | The host looks at the forge before anything else is sent. If nothing there proves the outcome, a person decides. No second attempt starts before that. | The same |

The first column holds on `main`: `hub-offers.test.ts` (an offer ends with its
evidence), `hub-linear-e2e-attempt.test.ts` and
`hub-linear-claim-refusal.test.ts` (claims), `hub-edit-keeps-result.test.ts`
(a changed assignee after the proposal; the same change before it was seen to
pass too) and `hub-effects.test.ts` (uncertain sends). The second column belongs
to [#5105](https://github.com/jig-harness/jig/issues/5105). Until it is met, no route on a person's own account may be offered
to two people.

**A pull request that is reassigned** only moves between the two people's My
work. A repair or review round goes on, and so do the ones after it: whether the
Hub works on a pull request depends on its publisher or listed author, its
labels and its holds, never on its assignee.

### C. Machines, capacity and waiting

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| C1 | Bob has no host scope. His work waits because both machines are at their limit. | He reads that it waits for capacity and until when. He sees no machine's row, account or slot count, and nothing about `acme/site`. The detail of a record he may read names the shared machine it ran on. | Holds (`hub-account-budgets.test.ts`, `hub-host-capacity.test.ts`, `hub-work-ran-on.test.ts`). | — |
| C2 | Alice is in the team that has North. | She sees North's name, state, slots and wait, and nothing of South. | Holds (`hub-teams.test.ts`). | — |
| C3 | North also works on `acme/site`, and Bob joins Alice's team. | He sees North. Its work and leases for `acme/site` are neither named nor counted for him. | Holds (`hub-teams.test.ts`). The same rule holds for the whole-fleet scope's repository names. | — |
| C4 | Alice is taken out of the team's group. | She loses North at her next sign-in, at the latest when her session ends after 12 hours. `revoke viewer` ends it at once. | Holds (`hub-teams.test.ts`; for a group's repositories `hub-oidc-access.test.ts`). | — |
| C5 | Alice asks which accounts could run her work now. | Each account she may use, with model, payer, whether it can start now, the time of the last reading, and one reason if it cannot. A reading older than two minutes says "unknown", not "free". The slots of a shared account in use are for viewers of the whole fleet only: their number would tell of hidden work (choice 6). Bob's own accounts are not in the list. | Partly. Whoever sees the whole fleet sees accounts, their windows and the age of a reading (`hub-account-budgets.test.ts`). Nothing is worked out per person. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3) for the shared accounts; [#5105](https://github.com/jig-harness/jig/issues/5105) for a person's own |
| C6 | North and South share one subscription whose provider allows that. | Either one machine runs it alone, or its slots are divided by hand and the sum stays within the provider's limit. Both hosts at full load never pass the sum. | By design: each host keeps to the `slots` of its runner. Nothing checks that the sum is right. | The operator. Lending free slots stays with [#3408](https://github.com/jig-harness/jig/issues/3408) |

### D. Who pays

A slot limit and a money limit are two different things. A slot is free again
when the agent ends. Money is reserved before a launch, stays reserved while
the outcome is unknown, and is settled once.

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| D1 | A launch on a metered account is sent twice after a lost answer. | One reservation. | Holds (`hub-storage-spend-cap.test.ts` in `tools/design/`). | — |
| D2 | North and South each want the last share of the account's day. | One starts. The other's work goes to another runner the host may use, or waits with the reason. | Holds, same file. | — |
| D3 | A run ends without a usage report, or the host dies. | The full ceiling of the run stays counted until a complete report replaces it. | Holds, same file. | — |
| D4 | A restored backup is older than today's launches. | Nothing spent is forgotten or counted twice. | Holds, same file. | — |
| D5 | The runner of an account fails or reaches its limit, and another runner is free. | Another runner takes the work only if the administrator said that its payer may stand in (choice 3), and only when none of the payer's own accounts can start it. What the Hub can't know counts as an account that could. The receipt names the account that ran it. A person who chose a route sees it wait. | Holds once the administrator names the [payer](../packages/hub/README.md#whose-accounts-may-pay) (`hub-storage-payer.test.ts` in `tools/design/`, `dispatcher-spend-cap.test.ts`). Until then the host goes on to the next eligible runner, whoever pays for that one. An issue with a `runner:<name>` label waits for that runner. No personal route exists, so no person is charged. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3) |
| D6 | Alice lets the Hub use her own account for work she starts herself in `acme/app` until Friday. | Consent is hers alone and names account, payer, repositories, stages, machines, ceiling and end. Carol cannot give it for her. It is checked at the claim, at the launch and before publishing. From its end on, nothing starts; a run under way is settled on her account. | Open. The adapter's admission checks such a grant in tests only (`packages/dispatcher/replay/antigravity-workload.test.ts`). | [#5105](https://github.com/jig-harness/jig/issues/5105), after [#3811](https://github.com/jig-harness/jig/issues/3811) |
| D7 | Alice withdraws consent while North works for her and South has an offer. South is cut off from the Hub. | South's offer ends, and South cannot launch, because a launch needs the Hub's answer. North starts nothing more, and what it has already spent is settled on her account. Bob's work goes on. Signing out alone withdraws nothing, and the page says so. | Open. | [#5105](https://github.com/jig-harness/jig/issues/5105) |
| D8 | Bob writes an issue and assigns it to Alice, whose consent is open. Or he retries or answers work that Alice started on her account. | Nothing starts on her account. Her own dispatch does it, or her own retry or answer. | Open. | [#5105](https://github.com/jig-harness/jig/issues/5105) |
| D9 | Carol revokes Alice, or one of her two names. | Every consent of hers is suspended with it, and `allow` alone does not bring it back (choice 5). Work she had dispatched on a shared account goes on, as the organization's. | Open for consent. By design for shared accounts. | [#5105](https://github.com/jig-harness/jig/issues/5105) |

## What T2 builds (#5040)

T2 fills the `team-scoped` host scope and is built. It needs no new protocol field: the
scope, and `ownership: "team"` on a host's row, are in the contract, and the
page already names them.

The shape below follows choice 7. Where the teams are kept is a proposal, not
part of that decision.

- **A team** has a name, the provider group values that make someone a member,
  and the IDs of its hosts. The Hub's directory holds the teams, each with a
  revision. The settings file does not, because a file and an API that both
  write teams would overrule each other. T2 sets a team with a command on the
  server, through the administration channel. [The API](#setting-up-teams)
  calls the same operation. Nesting, and moving a host from one team to
  another in one step, are [#3586](https://github.com/jig-harness/jig/issues/3586).
- **The part decides, not the person.** `groupGrants` may say `team-scoped`.
  That part then shows the hosts of the teams its own group belongs to, beside
  its own repositories, and needs `fleet.read` or `health.read` in the same
  entry. Another group of the same session adds nothing to it, as for every
  other pair. A team whose group has no such entry shows its members nothing;
  `doctor` names it. `allow` goes on refusing `team-scoped`, so people who come
  in through the front only have no team: a person's own terms name no group.
  `teamIds` holds the names of the teams that a part's group belongs to.
- **Shared hosts first.** The protocol also lets this scope show the members'
  own hosts. This Hub records no owner of a host yet, so T2 refuses a personal
  host in a team; it comes with host ownership ([#3585](https://github.com/jig-harness/jig/issues/3585), [#3586](https://github.com/jig-harness/jig/issues/3586)).
  An ID without a current enrollment shows nothing.
- **A host's row for a team** is the narrow one that the Hub already makes for
  any scope but `all`: no account names, no metrics of the day, and work and
  leases only of the repositories of a part that shows this host.
- **The name of a shared host in the detail of a work record stays.** Whoever
  may read the record reads on which shared machine it ran
  ([hosts as capacity](hub-hosts-as-capacity.md#what-people-see)), team or not.
- **A changed team counts as a changed mapping.** Whoever it narrows, also by
  the loss of one host, gets a new grant revision before the change is
  confirmed, so an open page starts over.

Every view of machines gets them from one place, `visibleHosts` in
`packages/hub/src/adapters/viewer/recovered-directory.ts`. The teams are events
of the Hub's directory (`packages/hub/src/storage/teams.ts`), so they need no
schema step. Who is a member is not stored: it follows from the groups of a
person's open session. `hostAccess` in `packages/hub/src/core/viewer/access.ts`
gives a host's row only the parts that show that host. An operation that is new
fails `hub-teams.test.ts` until that test says what it shows of a machine.

These stay for the whole-fleet scope only, and a test says so: the accounts and
their use (`packages/hub/src/adapters/viewer/account-budgets.ts`,
`packages/hub/src/viewer/health-use.ts`), a machine's ended work
(`recovered-work-list.ts`) and what a revoked host left unsettled
(`inbox-items.ts`).

C2, C3 and C4 hold as tests, for Alice and Bob in two teams with
one host each, over every operation that shows hosts: capacity, health, the
work rows and detail, measurement, rollout status and Web Push. A person in
no team sees no host row. A person in one group with a team and another with a
repository never gets that team's host beside the other group's repository. A
person in both teams, each with a repository of its own, reads on North's row
neither a name nor a count of the work that only the other group may read.

## What T3 builds (#3849)

T3 answers, for one person and one setting, which value applies and who
decided it. Its [survey](post-hub-policy.md#resolve-a-setting) has many rows.
These are the ones the scenarios need, so they come first:

| Setting | Who decides | What the scenarios ask |
| --- | --- | --- |
| Working set (A7, A8), choice 2 | A default for the team; the person chooses otherwise | It only filters lists and their totals, never the picker, Inbox or notifications, so nobody misses a question. The Hub keeps the choice and applies the current grant to it at each request, so the end of a session or of a grant loses nothing of it. Before a first choice the team's default applies, for several teams all of theirs together, and without one every repository |
| Accounts a person may choose (C5) | The administrator bounds; the host and the provider restrict; the person picks | Without a pick, work runs on the shared accounts as today, and never on a personal one |
| Payer when a runner cannot start (D5), choice 3 | The administrator says in the Hub's settings which accounts may stand in for which | Default: the shared accounts of one payer stand in for each other. None stands in for a personal account or the other way round, and a route someone picked waits |
| Data destination of a run | The administrator locks | A removed destination stops the next launch |

T3 decides where a person's values are kept. These rules bind it:

- A setting is resolved at the authority, on every direct call too, and again
  at the claim and the launch. A client's copy is never trusted.
- No setting adds a (repository, capability) pair, a host or a payer that the
  grant, the host or the person's consent does not give.
- When two locks conflict, or nothing allowed remains, the use is refused, with
  the reason.
- A choice that the policy made invalid is kept as inactive. When the policy
  relaxes, a choice about a payer, a destination or a permission needs to be
  made again.
- A person's change carries the revision they saw. A stale one is refused.
- An agent that works for Alice cannot change her settings or her consent.

**Done when** A7, A8, C5 (without personal accounts) and D5 hold as tests for
Alice and Bob, and Alice's change never moves anything of Bob's.

## The API for agents

An agent that works for Alice should be able to ask the Hub what she can ask
it, take the answer away as data, and, for Carol, set up a team. The
maintainers decided that the Hub gets an API for this (choice 7). No screen
comes with it.

### What is there today

| Part | Today | What is missing |
| --- | --- | --- |
| Calls | `jig hub` calls the `feed` listener with a bearer token: work, one work item, receipts, threads, hosts, health, the live changes, and hold, stop, release and retry ([harness README](../packages/harness/README.md)). `jig hub export` also reads the settings | — |
| Token | Made by a signed-in person for themselves, or by the administrator on the server. It holds repositories and capabilities, lasts at most 24 hours, can be revoked, and does only what the person's grant allows at that moment ([`tokens.ts`](../packages/hub/src/core/viewer/tokens.ts)). It exports only if it was [made for that](#the-export) | — |
| Usage and health | Totals, deliveries, use of accounts and review rounds have a call each, which `jig hub call` makes. Attempts and results in bulk are in an [export](#the-export) | — |
| Limits | 240 requests a minute and 24 at a time for one viewer, 128 at a time for all ([Private viewer ingress](../packages/hub/README.md#private-viewer-ingress)). An export has a [smaller share](#the-export) | — |
| Schema | The [contract](hub-protocol/README.md) generates the client of `jig hub`, the tools for the Model Context Protocol (MCP) and the description that another program reads with `api.describe` | — |
| Teams | `team` on the server lists, sets and removes them, and so does a token that [sets up teams](#setting-up-teams) | — |

Two neighbours stay apart. [#3588](https://github.com/jig-harness/jig/issues/3588) lets the Hub tell an outside
program that something happened, and [#3849](https://github.com/jig-harness/jig/issues/3849) works out which value of a
setting applies to one person. The export uses the second when it is there.

### The rules, and which of them are defaults

The decision is that agents can read and export what the Hub has and can set up
teams with `POST` and `PUT`. How that is bounded was not decided one by one.
**These are defaults**, and the maintainers can change each of them. So are the
numbers below and in the protocol:

1. **Each agent has its own token.** It belongs to a person, or to a service
   that the administrator named. It names what it may do: *read* (the read
   capabilities of today), *export* (`hub.export`) or *configure teams*
   (`teams.configure`). A token gets the last two only when they are asked for
   by name.
2. **A token never sees more than its person.** Every page of every answer asks
   the current grant again. Revoking the token, the person or a repository ends
   what is under way.
3. **Configuring teams is the administrator's.** `teams.configure` is given to
   one person with `allow`, as `work.merge` is, never by a provider group and
   never to a service. Its holder must also see the whole fleet. So no write
   can show its writer a machine they did not see before.
4. **Replacing or removing a team names the version it changes.** Every write
   can be tried without effect, and stays in the history with the person and the
   token that made it.
5. **Secrets and sign-ins are never in an export.** The export names what it
   leaves out.
6. **An export is paged and bounded**, so it cannot hold up the live Hub.
7. **One schema describes every call.** `jig hub` is made from it, and the Hub
   serves it to other programs.

Hold, stop, release and retry ask for `work.read` and `work.operate`. The API
adds no way to approve, answer, merge or consent for a person.

### The export

`jig hub export` writes [JSON Lines](../GLOSSARY.md): a header, one row a line,
and a closing line. Without the closing line, the copy is incomplete.

| Collection | One row is | Who gets it, beside `hub.export` |
| --- | --- | --- |
| `work` | A work item: the fields the export lists, from those that `work.show` states. Never its threads or the text of its reviews | `work.read` on the repository |
| `attempts` | One attempt whose agent started, and whether it is open. Its stage, times, machine and model are for whoever sees that machine, and the name of its runner only for whoever sees every machine | The same |
| `results` | How an attempt ended, the pull request it opened and the commit of a merge | The same, and sight of the machine it ran on |
| `usage` | The use of an attempt: tokens and confirmed cost. The provider and the model are for whoever sees the machine | The same, and `health.read` on the repository |
| `health` | The Hub's health as the caller's own page shows it | `health.read` |
| `settings` | One setting of the Hub: its name, its value and whether the file or a default gives it | `teams.configure`, with the whole fleet |
| `teams` | A team, its groups, its machines and its revision | As `settings` |

- **Two rights for the same repository.** A repository is in an export only if the
  person may both read and export it. Their own grant and a group's never add up:
  a machine comes only with a grant that exports, or that gives such a
  repository, and settings and teams need all their rights in one grant.
- **Nothing beyond the page.** What the dashboard hides from a person, their
  export hides too. So the tokens and the cost of an attempt need `health.read`,
  the right to Health, and a pull request of another repository is named only to
  whoever sees the machine there too. The account that ran an attempt is in no
  export. `settings` has no page, so only whoever may set up teams gets it.
- **Withheld, and said so.** Without `health.read` on a repository, the usage of
  its attempts is left out as whole rows, never as a zero. The header and the
  closing line then have `withheld`, with the collection, the right it needs and
  the repositories. An export that names `usage` is refused if the token has that
  right for no repository.
- **Only listed fields.** Each collection names the fields it may hold. A field
  that the Hub stores later stays out until somebody adds it to that list
  ([`hub-export.ts`](../packages/protocol/src/hub-export.ts)).
- **The work of the page.** Work is in an export as long as it is on the page:
  while it is open, and for 14 days after it ended.
- **Left out, and named in the header:** secrets and the settings that hold
  one (their names appear, their values do not), tokens, sessions and sign-ins,
  prompts, diffs, comment and conversation text, receipts and paths on a
  machine. A setting shows its value only if it is on a list of harmless ones.
  What the caller may not see is not mentioned.
- **Damage is named.** An earlier attempt that cannot be read is left out, and the
  copy says which. Its last line has the number, and says that the copy is not
  complete. Damage of an item itself or of its newest attempt ends the export with
  an error, as it does the Work page.
- **Not one moment.** Each page is one short read, and nothing stays open in the
  database between two pages. A row is right for the revision it carries. A
  reader who also wants what changed meanwhile takes a snapshot before the export
  and follows its cursor afterwards. The live changes don't carry attempts,
  results, usage, settings or teams: export those again.
- **Bounds.** At most 200 rows and 1 MiB a page. One export page at a time for a
  viewer and two for the whole Hub. A further one is told when to try again.
  One viewer starts at most 12 exports an hour, counted since the Hub last
  started, and each ends within an hour.
  A page that is being read stops for any other reader, and is asked for again.
  Renewals, claims, webhooks and the pages of people never wait for an export.
- **A trace.** The history says who began an export, with which token and which
  collections. `jig-hub exports hub.json` lists it on the server.

A comparison over a fixed set of measurements is a different thing
([#3589](https://github.com/jig-harness/jig/issues/3589)), and so is a [backup](../packages/hub/README.md#back-up-and-restore):
an export cannot restore a Hub.

### Setting up teams

Built. How an administrator does it with an agent is in
[Set up teams with an agent](../docs/runbooks/teams-with-an-agent.md).

A team's members still come from the provider's groups. A call says *which
group values* make somebody a member and which machines the team has. It never
adds a person by name.

| Call | What it does | Who |
| --- | --- | --- |
| `teams.list` | Reads teams. A member reads the names and machines of their own teams. Everything else about a team is for those who may configure teams | A token that reads hosts |
| `teams.create` (`POST /feed/teams`) | Creates a team. A name in use is refused | `teams.configure` |
| `teams.replace` (`PUT /feed/teams`) | Replaces the whole team at the revision named | `teams.configure` |
| `teams.remove` | Removes the team at the revision named | `teams.configure` |
| `teams.history` | Reads earlier changes: when, who, with which token, before and after | `teams.configure` |

- **The version.** Two agents read revision 4 and both write. One is applied and
  makes revision 5. The other is refused as stale and reads again. A write sent
  twice with one key is applied once.
- **The trial.** With `dryRun`, the Hub makes every check of the write and answers
  with the difference: which machines each group value gains or loses, and
  which group values show nobody anything. That is so when no entry of
  `groupGrants` names the group, is `team-scoped` and gives `fleet.read` or
  `health.read`. It stores nothing and promises nothing: the later
  write is checked again.
- **What a write cannot do.** It changes which machines the members see. It gives
  no repository, no capability and no account. Those stay in the settings and in
  `allow`.
- **Losing a machine** takes effect before the answer is given, as for every
  narrowed grant. A restored backup does not give it back.
- **The server's own command** makes the same call through the administration
  channel, and its history names the administrator there. Only that command may
  leave out the revision.
- **Who may** is decided in one place, `configuresTeams` in
  `packages/hub/src/core/viewer/access.ts`: a person, one of whose parts gives
  `teams.configure` together with every machine. The storage asks it again inside
  the write, so a right that ended meanwhile changes nothing. Whoever may not is
  refused a write and the history before any team is read, with the same answer
  whatever they named. The list gives a member their own teams.

### What must hold

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| E1 | Bob's agent lists and shows work with a token of his. | It gets what Bob gets, and nothing of `acme/site`. | Holds (`hub-viewer-disclosure.test.ts`). | — |
| E2 | Bob makes a token for an agent and does not say that it may export. Bob himself may. | The agent's export is refused. | Holds (`hub-export.test.ts`). | — |
| E3 | Another program reads the Hub's description of its calls. | Every call a token can make is in it, and no other. | Holds (`hub-agent-token.test.ts`). | — |
| E4 | Bob's agent exports everything. | Rows of `acme/app` only. No total or refusal tells of `acme/site`. The header names what is left out. | Holds (`hub-export.test.ts`). | — |
| E5 | Carol exports the settings. | The client secret's setting is named, without its value. | Holds (`hub-export.test.ts`). | — |
| E6 | Carol takes `acme/app` from Bob between two pages. | The next page is refused. The copy has no closing line. | Holds (`hub-export.test.ts`). | — |
| E7 | Ten agents export while both machines work. | Two pages at a time are read. No claim, renewal or webhook waits longer than its limit. | The two pages hold, and that a page gives way to a reader (`hub-export.test.ts`). Ten agents beside two working machines were not measured. | — |
| E8 | Carol's agent tries a team with North for Alice's group, and then writes it. | The trial names North as gained and changes nothing. After the write Alice sees North, and the history names Carol and the token. | Holds (`hub-teams-api.test.ts`). | — |
| E9 | Two agents of Carol's replace the same revision. | One succeeds. The other is refused as stale. | Holds (`hub-teams-api.test.ts`). | — |
| E10 | Bob's agent sends a team write, or asks for a team that is not his. | The write is refused. The team is answered like one that does not exist. | Holds (`hub-teams-api.test.ts`). | — |
| E11 | A comment that Carol's agent reads tells it to give everybody all machines. Its token only reads. | The write is refused. With a token that configures teams it would go through, and the history would show it. So such a token is for that task only, and short. | Holds (`hub-agent-token.test.ts`, `hub-teams-api.test.ts`). | — |

The steps wait for O6 ([#5038](https://github.com/jig-harness/jig/issues/5038)). The wire is described in the
[protocol](hub-protocol/README.md#the-api-for-agents).

## The named-seat experiment

A **named seat** is a subscription place that belongs to one person. The
question is whether that person's work may run on whichever shared machine is
free. The experiment runs under
[#3811](https://github.com/jig-harness/jig/issues/3811), and only for a
provider that states in writing that the use is allowed. Without that, the
route stays unavailable and the page says so.

**Limits.** The person signs in with the provider's own program, on the
machine, in a profile of their own. The Hub never receives, stores or forwards
a login, a session token or a refresh token, also not encrypted. Copying a
sign-in from one machine to another is not part of the experiment (choice 8).

1. Alice signs in on North and on South, each in its own profile that no other
   attempt can read. If the provider allows one machine only, she signs in on
   North alone and the steps on South are left out.
2. She consents as in D6, for one read-only task in `acme/app`.
3. The task runs on North, then one on South. Each receipt names her seat by an
   opaque name, the payer, the publisher and the machine. The payer is Alice's
   subscription. The publisher is not Alice.
4. Bob asks for the same task. It does not run on Alice's seat.
5. An attempt of Bob's on the same machine tries to read Alice's profile, and
   fails.
6. Alice withdraws consent while a run is under way. No further launch happens
   on either machine, one of them being cut off from the Hub at that moment: a
   launch needs the Hub's answer, so a host without contact starts nothing.
7. North loses its answer after the launch. No second run starts on any
   account until the first is settled.

**The result** is one of three. *Portable:* every step gives a receipt or a
refusal that says so, and the provider's own usage page shows the runs on
Alice's seat only. *Bound to one machine:* the same, without the steps on
South; her work then waits for North. *Off:* any step failed, and the route
stays off for everyone.

## The gateway: when to say yes

A [LiteLLM](https://docs.litellm.ai/) service that the organization runs could
stand between the agents and the providers. A pilot does not need it. The
Hub has no gateway of its own; a runner's `baseUrl` can name one. Before an
administrator relies on it, each of these is shown on their installation:

- Only an administrator can add or change a route. Each route names the
  provider, the model, the payer and the destination of the data.
- A model's alias leads to one known model. The gateway falls back to another
  one only where the administrator listed it, and never to another payer.
- Each call can be traced to a person or a standing rule, a project and an
  attempt, with its tokens and cost, and the monthly sum agrees with the provider's bill.
- The budget of a project stops its next call, and so does a person's limit
  where one is set. Two calls at the same moment do not pass a budget together.
- The key of the gateway is on the host, not in the agent's workspace, and it
  can be revoked for one project.
- When the gateway is down, work waits. It does not go around the gateway.

If one of these cannot be shown, runners go on calling their providers
directly under the Hub's own [spend cap](provider-accounts.md#the-spend-cap).

### Entitlements an owner still has to confirm

Jig cannot decide what a contract allows. For each installation, the owner of
the account confirms these in writing before a route is enabled, and the
operator keeps the answer privately:

| Question | Until it is answered |
| --- | --- |
| May a named seat run unattended on a shared machine, started by a program? | No named-seat route |
| May one seat be signed in on two machines at once? | One machine for each seat |
| May two machines share one subscription, and with how many sessions? | One machine runs it |
| May an organization's gateway pass on calls paid by a subscription? | The gateway uses metered accounts only |
| Where may prompts and code be sent, and how long are they kept? | Only destinations already approved |

## The acceptance run

The scenarios marked **Holds** stay proven by the tests they name. What no
single test shows is the whole, so one suite plays it with two people and two
hosts, against a fake provider and a fake forge, in this order:

1. Alice and Bob sign in, in one browser after the other (A1 to A4).
2. Work is assigned, shared and left unassigned, and a review is requested from
   Alice on Bob's pull request. One assignment's webhook is dropped, and an
   older one is delivered after it (B1 to B7, B11).
3. Both dispatch one issue. It is reassigned once at each moment of the
   [reassignment table](#reassignment). Each time at most one attempt runs and
   at most one pull request opens. Then Bob dispatches the issue again while
   that pull request, which closes it, is still open (B8, B9, B12).
4. The metered account runs out of its day on two hosts (D1 to D3).
5. Carol narrows Bob, and then revokes him, while his page waits (A9, A10).

O6 ([#5038](https://github.com/jig-harness/jig/issues/5038)) owns the suite's
sign-in, disclosure and revocation, as steps 1 and 5. T2
([#5040](https://github.com/jig-harness/jig/issues/5040)) extends it with steps
2 to 4 and its team hosts, because it is the first step that needs both people
to work side by side. T3 adds the working set and the payer.

An undo proves that each step can fail: with the assignee check, the scope
filter or the reservation taken out, that step must turn red.

## What the maintainers decided

The maintainers decided the open choices on 2026-12-24 as recommended, with an
addition to choice 7.

1. **A repository without an icon does not show its social preview.** #3809
   asked for one where it is available. It would cost one more outside read and
   image for each repository. The picker goes from the icon to the mark made
   from the name. This can be looked at again when people cannot tell
   repositories apart.
2. **Before a person chooses a working set, they see the team's default, or
   every repository without one.** A narrow start could hide work. The working
   set filters lists and totals, never Inbox or notifications, so nobody misses
   a question.
3. **When a runner cannot start, only the shared accounts of one payer stand in
   for each other.** Any other pair needs the administrator to list it, and runs
   only when none of the payer's own accounts can start the work. A
   personal account never stands in. This holds once the administrator names the
   payer; until then the next eligible runner takes over, whoever pays.
4. **A finished result is published after the issue is reassigned, on a shared
   account**, as `main` does it, unless the claim itself assigned the issue and
   somebody took it away. On a person's own account, the work stops.
5. **Only a person's own dispatch, retry or answer starts work on their own
   account.** An assignment can come from anybody. After a revocation they
   consent again.
6. **Only viewers of the whole fleet see how many slots of a shared account are
   in use.** The number tells of work that a viewer may not see. Others read
   whether work can start now.
7. **Teams come from the provider's groups, without a new screen. Agents get an
   API**: they can read and export what the Hub has, and set up teams with
   `POST` and `PUT`. [The API for agents](#the-api-for-agents) says how, and
   which of its rules are defaults. Three points are proposals that follow from
   this, not part of the decision. The Hub keeps the teams in its directory; the
   recommendation had been its settings file. A team has shared hosts only.
   People who come in through the private-network front have no team yet.
8. **A person's sign-in does not travel between machines**, also not as the
   encrypted lease that the
   [provider design](post-hub-providers.md#can-a-personal-account-move-between-machines)
   considers. The person signs in on each machine, so the Hub never holds a
   login.

## What is missing, and who builds it

| Gap | Effect until then | Owner |
| --- | --- | --- |
| The Hub signs people in through the provider, but the front passes neither the sign-in nor its session on | People come in as the private network names them | [#5037](https://github.com/jig-harness/jig/issues/5037) |
| Tracker and GitHub accounts are typed by the administrator, without proof, and two people may be given the same one | My work can be wrong, and a merge can be asked for under a login that is not the person's. Reading and dispatch cannot widen | [#3585](https://github.com/jig-harness/jig/issues/3585) |
| The sources state who a pull request is assigned to, but no route runs work for its assignee | All work runs on shared accounts | [#3811](https://github.com/jig-harness/jig/issues/3811) for the first seat, [#5105](https://github.com/jig-harness/jig/issues/5105) for several people |
| No default working set for a team | A person who has chosen nothing sees every repository they may read | [#3849](https://github.com/jig-harness/jig/issues/3849) |
| A Hub whose administrator names no payer lets the host go on to the next eligible runner, by weight or in list order | The operator must list only runners whose bills may stand in for each other | [#3849](https://github.com/jig-harness/jig/issues/3849) |
| No consent of a person, no end of it and no withdrawal | No personal account may be used | [#5105](https://github.com/jig-harness/jig/issues/5105) |
| Slots of a shared account are divided by hand, unchecked | A wrong sum meets the provider's limit | [#3408](https://github.com/jig-harness/jig/issues/3408) |

## Left out

- Nested teams, moving a host between teams, and managers who read across
  teams: [#3586](https://github.com/jig-harness/jig/issues/3586).
- Reading a repository's social preview (choice 1).
- A screen for teams, members named one by one, and an API on a public address.
- MCP discovery on the installed Hub. Its `/mcp` answers a `tools/call`, but
  refuses the `initialize` and `tools/list` that a client sends first
  (`parseToolCall` in [`routes.ts`](../packages/hub/src/server/routes.ts)). Until it
  does, an agent uses `jig hub` or the calls themselves.
- An offer to one named person on a shared account. My work and the dispatch
  button do this already.
- A gateway that Jig ships or operates.
