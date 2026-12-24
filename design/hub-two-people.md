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
concrete. It changes no decision record.

## The cast

- **Alice** and **Bob**, two developers. Both may read and operate
  `acme/app`. Alice may also read `acme/site`, and Bob may not. Only Alice may
  merge in `acme/app`.
- **North** and **South**, two shared Linux machines, each with a dispatcher
  enrolled as a [host](hub-hosts-as-capacity.md). Neither belongs to a person.
- **Carol**, the administrator. She has the Hub's command line.

### Six things that are not the same

A mistake here usually comes from taking one of these for another. Each can
change while the other five stay as they are.

| Thing | What it answers | Where the Hub has it | What it never does |
| --- | --- | --- | --- |
| **Person** | Who is asking? | `principalId` of `LiveViewerGrant` ([`ports.ts`](../packages/hub/src/core/viewer/ports.ts)), in the namespace `front:` or `oidc:` | Give access by itself |
| **Grant** | What may they see and do, and where? | `parts`: the person's own terms, and one part for each mapped group of the session. Asked as (repository, capability) pairs through [`access.ts`](../packages/hub/src/core/viewer/access.ts) | Name a payer, or lend one part's capability to another part's repository |
| **Working set** | Which of the repositories they may see do they want to see now? | Not kept. The page has a repository filter, `repoIds` | Widen a grant |
| **Publisher** | Under which name does a push or a pull request appear? | The host's publisher configuration, the same whoever asked. A merge is asked for under the person's own login, `forgeLogin` or `forgeLogins` | Say who asked for the work, or who pays |
| **Execution account** | Whose sign-in does the agent run under? | The host's runner: its `signIn`, and `account.name` as its public name | Follow from repository access, or from owning a host |
| **Payer** | Who gets the bill? | Not kept apart. It is whoever owns the execution account; a metered account has a daily cap at the Hub | Change because an account failed |

The **assignee** of an issue or pull request is none of the six. It is a fact
that the tracker states. It decides whose **My work** shows the item.

## Rules the scenarios rest on

1. **A name typed by an administrator may sort, never authorize.** Carol
   states Alice's tracker accounts (`workIdentities`) and GitHub login in the
   grant. A wrong one puts rows into the wrong My work, within what the viewer
   may read anyway. Whatever acts as a person or spends their account needs
   proof by that person: today the page's own GitHub sign-in for a merge.
2. **Assignment sorts, it does not start or pay.** On a shared machine, under
   a shared account, work starts by the pickup label, by declared priorities
   or by a person's dispatch, and any person with `work.operate` on the
   repository may dispatch it.
3. **A reassignment stops work only while it can still be stopped cleanly, or
   when it takes the issue away from the Hub.** The
   [table below](#reassignment) has each moment. Work on one person's own
   account follows a stricter rule: it stops when the assignment leaves that
   person, because their consent covered their own work.
4. **Silence is not an answer.** An assignee that the last complete read did
   not state is unknown. Only a stated empty list is unassigned.
5. **What a viewer may not see, they may not count.** A total, a filter, a
   wait or an error says no more than the rows do.

## Scenarios

The state of each scenario is one of these:

- **Holds:** a test on `main` proves it. The table names the test's file.
- **Seen:** a trial run on `main` of 2026-12-24 (`c1db56a390`) showed it, and no
  test keeps it.
- **Partly:** the Hub does some of it. The table says what is missing.
- **Open:** nothing does it yet. The last column names the issue that does.

File names without a folder are in `tools/packages/`.

### A. Signing in, and what each person sees

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| A1 | Alice signs in with the company's provider, and later signs out. | A session of at most 12 hours. After sign-out the session is refused, a prepared request is not stored, and the page keeps nothing on the device. | Partly. The session's life holds (`hub-viewer-sessions.test.ts`; `live-viewer-kept.test.ts` in `packages/app/src/__tests__/`). No route opens one. | [#5035](https://github.com/jig-harness/jig/issues/5035) (O3), [#5037](https://github.com/jig-harness/jig/issues/5037) (O5) |
| A2 | Bob signs in on the browser Alice just used, with a second tab still open. | Bob never sees a row Alice had. The old tab empties when Alice signs out. | Holds for the page (`live-viewer-kept.test.ts`, `signed-out-elsewhere.test.ts`). To be repeated with two provider sign-ins, where the callback ends the session the browser carried. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A3 | Bob asks for `acme/site`: in a list, a search, a total, by its exact work ID, through the command line and through MCP. | Each answer is the same as for work that does not exist. | Holds, for every mounted viewer route (`hub-viewer-disclosure.test.ts`, `hub-work-list.test.ts`). With two provider identities: O6. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A4 | Alice is in one group that reads `acme/site` and in another that operates `acme/app`. | She cannot operate `acme/site`. | Holds (`hub-oidc-access.test.ts`, `hub-oidc-reads.test.ts`). | — |
| A5 | Alice uses one GitHub login for `acme` and another for `acme-labs`. | A merge is asked for and recorded under the login of the repository's owner. An owner without a login has none. | Holds for logins Carol typed (`hub-merge-grant.test.ts`). | — |
| A6 | Alice links a second GitHub identity or a tracker account herself. | The Hub accepts it only with proof from that provider. The same account cannot be linked to two people. Unlinking takes effect at once. | Open. Today Carol types the accounts, unproved. Two grants may name the same account. | [#3585](https://github.com/jig-harness/jig/issues/3585), with its verified GitHub login |
| A7 | Alice opens her repository picker. | It offers every repository she may read and no other. She picks `acme/app`; lists and totals then follow the choice. An empty choice shows nothing. A repository she loses leaves the choice. | Partly. The filter exists for one page and is not remembered. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3) |
| A8 | Each repository in the picker shows an image. | The configured icon; without one, the social preview where the Hub has it; without one, a mark made from the repository's name, always the same. Bob's replies carry no icon of `acme/site`, and his browser asks no outside server for one. | Partly. The configured or conventional icon and its scope hold (`hub-repo-icon.test.ts`). The Hub reads no social preview, so that step is passed over. All other repositories share one neutral mark. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3), with the picker |
| A9 | Carol takes `acme/app` from Bob while his page waits for changes. | The waiting request ends without a row of `acme/app`, the page is told to start over, and the next answers do not know the repository. | Holds (`hub-viewer-server.test.ts`, `hub-viewer-feed.test.ts`). | — |
| A10 | Carol revokes Bob during a watch. He signs in again; his group still maps to `acme/app`. | The watch ends, his tokens end, and the sign-in is refused until Carol allows him. | Holds below the sign-in route (`hub-oidc-access.test.ts`). Through the route: O6. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |
| A11 | Alice dispatched work as `front:alice` and now signs in through the provider. | The Hub sees two people. What the first one dispatched is in the second one's My work only if it is assigned to her. The administrator revokes both names to end her access. | Holds by design; `doctor` is to warn about it. | [#5038](https://github.com/jig-harness/jig/issues/5038) (O6) |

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
| B5 | An issue has two assignees, Alice and Bob. | It is in both people's My work. The Hub states no single assignee for it. | Holds (`hub-source-facts.test.ts`, `hub-work-list.test.ts`). | — |
| B6 | A read of the issue fails, or leaves the assignees out. | The Hub keeps what the last read stated and calls the field unknown when none did. It never fills in the author. | Holds (`hub-source-facts.test.ts`, `hub-tracker-assignees.test.ts`). | — |
| B7 | A webhook about an assignment is lost, or an older one arrives late. | The periodic read finds the new assignee. The older one changes nothing. | Holds (`hub-live-state.test.ts`, `hub-webhook-intake.test.ts`). | — |
| B8 | Alice and Bob dispatch the same issue at the same moment, while the Hub would pick it up by its label. | One offer, one claim, one attempt, also after a restart. | Holds (`hub-linear-dispatch.test.ts`). | — |
| B9 | North and South both have room for one issue. North dies while it works. | One host gets it. South gets it only after North's lease has ended. | Holds (`hub-several-hosts.test.ts`). | — |
| B10 | Alice and Bob answer the same question of an agent at the same moment, differently. | One answer counts. The other person is told that it was already decided. | Holds (`hub-question.test.ts`). | — |
| B11 | Bob's grant names no account of his at all. | His My work shows what Everyone shows, within his grant. The administrator names his accounts to narrow it. | Seen. | [Acceptance run](#the-acceptance-run), step 2 |

#### Reassignment

An issue moves from Alice to Bob while the Hub deals with it.

| When | Shared account (today) | One person's own account (when such a route exists) |
| --- | --- | --- |
| Before an offer | The item changes My work. Whether it starts does not depend on who has it on GitHub. A Linear issue that somebody has is not picked up. | Offered only to the new assignee's own route |
| Offered, not claimed | The offer rested on the earlier facts, so its claim is refused. The Hub judges the issue again and may make one new offer. | The offer ends. Nothing starts for Alice |
| Claimed, the agent has not started | The attempt ends, unless the change is the claim's own write. | The attempt ends, and its reservation is given back |
| The agent works, or its result waits | The result is still published, once, under the publisher. An assignee is one of the facts a person may sort meanwhile. If the claim itself assigned the issue, taking it away stops the result. | No further launch and no publication. What was already spent stays with Alice. Bob's attempt is a new one, on his own route |
| A push or pull request may have been sent, without an answer | The Hub looks at the forge before anything else is sent. No second attempt starts until it knows. | The same |

The first column holds on `main`: `hub-offers.test.ts` (an offer ends with its
evidence), `hub-linear-e2e-attempt.test.ts` and
`hub-linear-claim-refusal.test.ts` (claims), `hub-edit-keeps-result.test.ts`
(a changed assignee lets the finished result open its draft once) and
`hub-effects.test.ts` (uncertain sends). The second column belongs to the
route that first runs on a person's own account
([#3811](https://github.com/jig-harness/jig/issues/3811)). Until it is met, no
such route may be offered to two people.

### C. Machines, capacity and waiting

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| C1 | Bob has no host scope. His work waits because both machines are at their limit. | He reads that it waits for capacity and until when. He sees no machine, account or slot count, and nothing about `acme/site`. | Holds (`hub-account-budgets.test.ts`, `hub-host-capacity.test.ts`). | — |
| C2 | Alice is in the team that has North. | She sees North's name, state, slots and wait, and nothing of South. | Open. A `team-scoped` viewer sees no host. | [#5040](https://github.com/jig-harness/jig/issues/5040) (T2) |
| C3 | North also works on `acme/site`, and Bob joins Alice's team. | He sees North. Its work and leases for `acme/site` are neither named nor counted for him. | Open for teams. The same rule holds for the whole-fleet scope's repository names. | [#5040](https://github.com/jig-harness/jig/issues/5040) (T2) |
| C4 | Alice is taken out of the team's group. | She loses North at her next sign-in, at the latest when her session ends after 12 hours. `revoke viewer` ends it at once. | Open for hosts; holds for a group's repositories (`hub-oidc-access.test.ts`). | [#5040](https://github.com/jig-harness/jig/issues/5040) (T2) |
| C5 | Alice asks which accounts could run her work now. | Each account she may use, with model, payer, free slots, the time of the last reading, and one reason if it cannot start. A reading that is too old says "unknown", not "free". Bob's own accounts are not in the list. | Partly. Whoever sees the whole fleet sees accounts, their windows and the age of a reading (`hub-account-budgets.test.ts`). Nothing is worked out per person. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3) for what a person may choose; [#3811](https://github.com/jig-harness/jig/issues/3811) for a personal account |
| C6 | North and South share one subscription whose provider allows that. | Either one machine runs it alone, or its slots are divided by hand and the sum stays within the provider's limit. Both hosts at full load never pass the sum. | Holds by configuration: `slots` of each host's runner. The Hub does not check the sum. | The operator. Lending free slots stays with [#3408](https://github.com/jig-harness/jig/issues/3408) |

### D. Who pays

A slot limit and a money limit are two different things. A slot is free again
when the agent ends. Money is reserved before a launch, stays reserved while
the outcome is unknown, and is settled once.

| # | Scenario | Expected | State | Built by |
| --- | --- | --- | --- | --- |
| D1 | A launch on a metered account is sent twice after a lost answer. | One reservation. | Holds (`hub-storage-spend-cap.test.ts` in `tools/design/`). | — |
| D2 | North and South each want the last share of the account's day. | One starts. The other's work waits, with the reason. | Holds, same file. | — |
| D3 | A run ends without a usage report, or the host dies. | The full ceiling of the run stays counted until a complete report replaces it. | Holds, same file. | — |
| D4 | A restored backup is older than today's launches. | Nothing spent is forgotten or counted twice. | Holds, same file. | — |
| D5 | The runner of a metered account fails or reaches its limit, and another runner is free. | Another runner may take the work only if the choice of payer allows it. Nobody's personal account ever takes over by itself. A person who chose a route sees it wait. | Partly. The host goes to the next runner the operator listed, whoever pays for that one. No personal route exists, so no person is charged. | [#3849](https://github.com/jig-harness/jig/issues/3849) (T3) |
| D6 | Alice lets the Hub use her own account for her work in `acme/app` until Friday. | Consent is hers alone and names account, payer, repositories, stages, machines, ceiling and end. Carol cannot give it for her. It is checked at the claim, at the launch and before publishing. | Open. The adapter's admission checks such a grant in tests only (`packages/dispatcher/replay/antigravity-workload.test.ts`). | [#3811](https://github.com/jig-harness/jig/issues/3811) |
| D7 | Alice withdraws consent while North works for her and South has an offer. | South's offer ends. North starts nothing more, and what it has already spent is settled on her account. Bob's work goes on. Signing out alone withdraws nothing, and the page says so. | Open. | [#3811](https://github.com/jig-harness/jig/issues/3811) |

## What T2 builds (#5040)

T2 fills the `team-scoped` host scope. It needs no new protocol field: the
scope, and `ownership: "team"` on a host's row, are in the contract, and the
page already names them.

- **A team** has a name, the provider group values that make someone a member,
  and the IDs of its hosts. The Hub's settings hold the teams beside
  `oidc.groupGrants`. They are read at the start, like the mapping. Nesting
  and moving hosts between teams at run time are
  [#3586](https://github.com/jig-harness/jig/issues/3586).
- **The part decides, not the person.** `groupGrants` may say `team-scoped`.
  That part then shows the hosts of the teams its own group belongs to, beside
  its own repositories. Another group of the same session adds nothing to it,
  as for every other pair. `allow` goes on refusing `team-scoped`: a person's
  own terms name no group.
- **Only shared hosts** can be given to a team. A personal host stays its
  owner's ([hosts as capacity, decision 1](hub-hosts-as-capacity.md#decisions)).
  An ID without a current enrollment shows nothing.
- **A host's row for a team** is the narrow one that the Hub already makes for
  any scope but `all`: no account names, no metrics of the day, and only work
  and leases of repositories the viewer may read.
- **A changed team counts as a changed mapping.** Whoever it narrows gets a new
  grant revision before the Hub serves, so an open page starts over.

These places know only `none` and `all` today, or give a team-scoped viewer
nothing. T2 has to visit each:

| Place | Today |
| --- | --- |
| `visibleHosts` in `packages/hub/src/adapters/viewer/recovered-directory.ts` | `team-scoped` gives no host |
| `teamIds` in the same file and in `packages/hub/src/identity/viewer-sessions.ts` | Always empty |
| `GroupGrant` and `narrows` in `packages/hub/src/core/viewer/group-access.ts` | A group's scope is `none` or `all`. A lost team host would not count as narrowing |
| `packages/hub/src/program/oidc-config.ts` | Refuses `team-scoped` |
| `widestFleet` in `packages/hub/src/core/viewer/access.ts` | Names one scope for several parts. The hosts must keep coming from `visibleHostIds` |
| `ownership` in `packages/hub/src/adapters/viewer/host-capacity.ts` | Says `team` for every shared host shown to a scope other than `all` |

**Done when** C2, C3 and C4 hold as tests, for Alice and Bob in two teams with
one host each, over every operation that shows hosts: capacity, health, the
work rows and detail, measurement, rollout status and Web Push. A person in
no team sees no host. A person in one group with a team and another with a
repository never gets that team's host beside the other group's repository.

## What T3 builds (#3849)

T3 answers, for one person and one setting, which value applies and who
decided it. Its [survey](post-hub-policy.md#resolve-a-setting) has many rows.
These are the ones the scenarios need, so they come first:

| Setting | Who decides | What the scenarios ask |
| --- | --- | --- |
| Working set (A7, A8) | A default for the team; the person chooses otherwise | It only filters. It is worked out against the current grant at each request. A lost repository is dropped and does not come back by itself |
| Accounts a person may choose (C5) | The administrator bounds; the host and the provider restrict; the person picks | Nothing is chosen for a person who has not picked |
| Payer when a runner cannot start (D5) | The administrator says which accounts may stand in for which | Default: none stands in for a personal account, and a route someone picked waits |
| Data destination of a run | The administrator locks | A removed destination stops the next launch |

T3 decides where the values are kept. These rules bind it:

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
sign-in from one machine to another is not part of the experiment.

1. Alice signs in on North and on South, each in its own profile that no other
   attempt can read. If the provider allows one machine only, the experiment
   ends here with that answer: her work waits for that machine.
2. She consents as in D6, for one read-only task in `acme/app`.
3. The task runs on North, then one on South. Each receipt names her seat by an
   opaque name, the payer, the publisher and the machine. The payer is Alice's
   subscription. The publisher is not Alice.
4. Bob asks for the same task. It does not run on Alice's seat.
5. An attempt of Bob's on the same machine tries to read Alice's profile, and
   fails.
6. Alice withdraws consent while a run is under way. No further launch happens
   on either machine, one of them being cut off from the Hub at that moment.
7. North loses its answer after the launch. No second run starts on any
   account until the first is settled.

**It passes** when each step gives a receipt or a refusal that says so, and
the provider's own usage page shows the runs on Alice's seat only. One failed
step keeps the route off for everyone.

## The gateway: when to say yes

A [LiteLLM](https://docs.litellm.ai/) service that the organization runs could
stand between the agents and the providers. A pilot does not need it. The
Hub has no gateway of its own; a runner's `baseUrl` can name one. Before an
administrator relies on it, each of these is shown on their installation:

- Only an administrator can add or change a route. Each route names the
  provider, the model, the payer and the destination of the data.
- A model's alias leads to one known model. The gateway falls back to another
  one only where the administrator listed it, and never to another payer.
- Each call can be traced to a project and an attempt, with its tokens and
  cost, and the monthly sum agrees with the provider's bill.
- The budget of a project stops its next call. Two projects that call at the
  same moment do not pass it together.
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
   Alice on Bob's pull request (B1 to B6, B11).
3. Both dispatch one issue. It is reassigned once at each moment of the
   [reassignment table](#reassignment). Each time at most one attempt runs and
   at most one pull request opens (B7 to B9).
4. The metered account runs out of its day on two hosts (D1 to D3).
5. Carol narrows Bob, and then revokes him, while his page waits (A9, A10).

O6 ([#5038](https://github.com/jig-harness/jig/issues/5038)) owns the suite's
sign-in, disclosure and revocation, as steps 1 and 5. T2 extends it with steps
2 to 4 and its team hosts, because it is the first step that needs both people
to work side by side. T3 adds the working set and the payer.

An undo proves that each step can fail: with the assignee check, the scope
filter or the reservation taken out, that step must turn red.

## What is missing, and who builds it

| Gap | Effect until then | Owner |
| --- | --- | --- |
| No route opens a session, and the front does not pass one | People come in through the private-network front only | [#5035](https://github.com/jig-harness/jig/issues/5035), [#5037](https://github.com/jig-harness/jig/issues/5037) |
| Tracker and GitHub accounts are typed by the administrator, without proof, and two people may be given the same one | My work can be wrong. Access cannot | [#3585](https://github.com/jig-harness/jig/issues/3585) |
| The sources state who a pull request is assigned to, but no route runs work for its assignee | All work runs on shared accounts | [#3811](https://github.com/jig-harness/jig/issues/3811), for the first personal route |
| No team, and no host for a `team-scoped` viewer | Machines are shown to all or to none | [#5040](https://github.com/jig-harness/jig/issues/5040) |
| No kept working set, and one neutral mark for all repositories without an icon | The person filters each page again | [#3849](https://github.com/jig-harness/jig/issues/3849) |
| The payer is not recorded apart from the account, and runners fail over in the operator's order | The operator must list only runners whose bills may stand in for each other | [#3849](https://github.com/jig-harness/jig/issues/3849) |
| No consent of a person, and no withdrawal | No personal account may be used | [#3811](https://github.com/jig-harness/jig/issues/3811) |
| Slots of a shared account are divided by hand, unchecked | A wrong sum meets the provider's limit | [#3408](https://github.com/jig-harness/jig/issues/3408) |

## Left out

- Nested teams, moving a host between teams, and managers who read across
  teams: [#3586](https://github.com/jig-harness/jig/issues/3586).
- Reading a repository's social preview. It is one more outside read and image
  for each repository, and the mark made from the name serves the same end.
  It returns when people cannot tell repositories apart.
- An offer to one named person on a shared account. My work and the dispatch
  button do this already.
- A gateway that Jig ships or operates.
