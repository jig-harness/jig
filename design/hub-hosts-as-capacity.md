# Hosts as capacity

**What problem this solves.** A team adds a second machine because it
wants more work done at once. From then on the Hub has to pick a machine
for each piece of work, and people start to see machine names they never
asked for. This design lets a host report how much work it can take and
keeps machine details in the views for people who run the fleet.

This proposal extends [plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
and [the hosted hub](hosted-hub.md). It changes no decision record. A part
marked **future** has not been tried and is not planned in the steps.

A **host** is the Hub's enrolled dispatcher, which runs work on a machine
or manages a cluster. A **user** is a viewer without
fleet access. In these views an **administrator** is a viewer whose
[existing fleet grant](hub-protocol/catalog-identity-and-sources.md#op-view-15--hostcapacity-v-1)
permits the host and the fields being shown. Renaming requires host
administration authority.

## Decisions

[ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)
puts account choice, execution credentials, local checks and capacity on
the host. Hosts initiate contact with the Hub. After a lost host's lease
lapses, the Hub can offer the work elsewhere when it is safe to retry.
[ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)
distinguishes where a session runs from which agent runs in it. The
[hosted Hub routing rules](hosted-hub.md#routing-facts) leave routing
choices on the host. A cluster runtime follows the same Jig admission,
budget, retry and settlement rules as a local process. See the
[workload identity study](hub-workload-identity-research.md#run-a-full-coding-environment).

A maintainer decided these questions of this design on 2026-12-21:

1. Whoever may read a record sees the name of the shared host it ran on. A
   personal machine shows as "a personal host".
2. Display names are independent of network addresses, and
   [nobody has to maintain names](#names-without-upkeep).
3. The Hub gets no processor or memory figures. The host uses them itself,
   and an administrator reads "limited by load".
4. A repair round prefers its last host and doesn't wait for it.
5. Two hosts use one account with separate sign-ins, or with its slots
   divided by hand. Lending slots comes later, if a fixed split wastes
   capacity.
6. The [optional fields](#what-the-protocol-needs-now) go into the protocol
   before its release.

## Starting point

This table describes the [2026-12-21 baseline at `5cff33a1b`](https://github.com/jig-harness/jig/commit/5cff33a1b).

| Part | Baseline behavior |
| --- | --- |
| Choosing a host | The host needs a current grant for the repository. With several hosts the Hub also checks recent feed activity and free slots. It prefers the previous host when eligible, then the host with the most free slots. See [host choice](../packages/hub/src/program/host-choice.ts). |
| Free slots | The Hub subtracts open attempts and claimable offers from enrolled slots. It passes over an idle host reporting degraded status and zero available slots. See [host load](../packages/hub/src/storage/host-load.ts). |
| Choosing a runner | The host applies local account and model settings, including stage, tier, weight and cap. See [runner choice](../packages/dispatcher/src/host/runner-choice.ts). |
| Host status | The dispatcher reports slot and attempt counts, skipped accounts and reasons work has no runner. See [status reporting](../packages/dispatcher/src/host/status.ts). |
| Lost host | An attempt without a proposal can lapse after its five-minute lease and a minute of grace. An issue can recover its try on its first lapse. A pending proposal stays with its host unless the work is stopped. Unsettled writes can keep targets locked. See [lease lapse](../packages/hub/src/storage/lapse.ts). |
| Where the agent runs | An isolated process on Linux, using [bubblewrap](https://github.com/containers/bubblewrap). See [harness isolation](../packages/harness/src/isolation.ts). |
| Name | The join command sends an enrollment label and defaults to the machine name. See [enrollment](../packages/dispatcher/src/enrollment/cli.ts). |

The build starts from the repository turns, degraded capacity reports and
shorter automatic offers in [#4266](https://github.com/jig-harness/jig/pull/4266),
the scoped Fleet Health cards and fallback labels in
[#4225](https://github.com/jig-harness/jig/pull/4225), and the scoped account
budget reports in [#4260](https://github.com/jig-harness/jig/pull/4260).
Pre-claim memory checks and the implementation of the protocol's
[`work.decline`](hub-protocol/catalog-host-and-worker.md#op-host-21--workdecline-v-1)
are steps in this design.

## What people see

Users see work and whether it moves. Administrators also see machines.

| View | User | Administrator |
| --- | --- | --- |
| Work, the list | State and time. No host name. | The same. The host filter stays. |
| Work, a record's detail | One line, "Ran on *name*", for a shared host, or "Ran on a personal host" | The same for every host, with a link to its card in Health |
| Queue | "Waiting", "Offered" or "Running" in place of the host column | The same |
| Merge | "Free capacity" where the page says "a free host" | The same, and the host in the detail |
| Inbox | Repository and question. No host name. | The same |
| Health | Whether work waits for capacity and, when known, until when | A card for each host: name, slots in use, usable slots and what limits them, accounts at their limit, last contact |
| Filters | No host filter | Host filter |
| Reasons in the text | "Waits for capacity until 14:10." | The host and runner that are full or passed over |

These go away for users: host names in the Work, Queue, Merge and Inbox
lists, the text "On a host", the host filter, and any sentence that makes
the host the subject ("The host already started publishing this result"
becomes "Publishing has already started").

These rules hold in every view:

- **The name is a display label.** The network address is separate from
  that label and is kept out of the work view.
- **A shared host's name goes with the record.** Whoever may read the work
  may read the name of the shared host it ran on. They get no host ID,
  slots, status or other work of that host.
- **A personal host stays private.** A user reads "Ran on a personal host".
  Its name is for its owner and administrators.
- **A user never needs a host to act.** Dispatch, approval, stop and retry
  name the work.

### Names without upkeep

Naming is automatic. The join command can suggest the machine name when
the operator leaves the name blank. The Hub assigns a unique display name
at approval, using a generated name when there is no usable suggestion.
The name is independent of the host's identity and grant.

| The host joins with | Its name |
| --- | --- |
| A name of its own, given or the machine's | That name |
| A name that another enrolled host has | A short generated one, such as `host-k7m2` |
| No name, or a machine name that says nothing: `localhost`, a container's ID, or a label derived from an address | A short generated one |
| A pool name, written `builders-#` | The pool name with the next number: `builders-1`, `builders-2` |

- A generated name is random. It isn't cut from the host ID, which users
  don't get.
- The host keeps its name when it restarts. It also gets it back when it
  joins again with the same key, unless another host took it meanwhile.
- An administrator with host administration authority may change a name.
  The Hub refuses a name already in use.
- A name is free again once its host has left, so a machine that is
  installed anew gets its old name back. Pool numbers aren't used twice.
- The existing enrollment label carries the pool name. Each host in a
  naming pool keeps its own enrollment and slots.

### When a host is gone

A user follows the work, so a host that went away changes little for them:

| The work | What a user sees |
| --- | --- |
| Ended there | The last shared display name stays with the record. A private host still appears as "a personal host". |
| Was running there | The work state follows the lease and retry rules. The detail follows the same visibility rules for the last attempt. |
| Has a result there that waits for approval | "This result can't be published until its host is back", and the offer to stop the work |
| Ran on a host the Hub has no record of | No line |

An administrator also sees that the host is silent, and since when, or that
it has left.

## Scheduling

### What a host says

The host reports its [usable slots](../GLOSSARY.md#usable-slots), the
total number of agents it can run at once under current local limits.
Processor and memory figures stay on the host.
That keeps the decision at the host, and it works the same for a laptop
and for a cluster.

| Fact | How it reaches the Hub |
| --- | --- |
| Most attempts it may hold | Enrolled slots, approved at enrollment |
| Usable slots | New in `host.status`: `usableSlots`, 0 to 200 |
| Why there are fewer than usual | New in `host.status`: `limitedBy`, a short code such as `paused`, `draining`, `load` or `accounts` |
| Processor and memory | Stay on the host. They lower the usable slots. |
| Repositories | The existing repository grant |
| Kinds of work and tools | The host declines what no runner takes. Declared lists are **future**. |
| Isolation it offers | A word in the existing `host.hello.capabilities[]`. **Future**, once there are two kinds. |
| Accounts | The existing scoped account reports use operator-chosen labels. Sign-ins and provider identities stay on the host. |

A change in usable slots or its limit reason triggers a status sample
alongside the existing status updates. The Hub accepts newer samples for
the active host process. A sample with room can prompt offer selection.

### How the Hub chooses

1. Keep the hosts whose grant names the repository, that asked for their
   feed lately, and that have not declined this work.
2. Keep those with room. Room is the smaller of *enrolled slots less open
   attempts* and *usable slots less running agents*, less the offers not
   claimed yet. An attempt waiting for approval counts only toward open
   attempts. The Hub uses its own attempt and offer records alongside
   the sample so a new claim consumes room before the next status.
   A stale sample uses the existing capacity rules.
3. Take the host of the work's last attempt if it is still in the list.
4. Otherwise take the one with the most room.

A host that omits `usableSlots` keeps the existing capacity calculation.
The host still checks local capacity before claiming. An operator can
reduce work on a machine by enrolling it with fewer slots.

### When load counts, and how a host refuses

A host checks its load **before it claims**. A claim spends a try.
A decline leaves the try available.

- **Memory.** The operator states what one agent needs and how much must
  stay free. The host leaves a slot unused when the free memory, or what
  is left of its service's own limit, doesn't cover both. Without the
  setting nothing changes.
- **Processor.** **Future.** Agents mostly wait for a model, but their
  tests can time out on a busy machine. Measure that before choosing a
  threshold.
- **Running agents are never ended for load.** Load only stops new ones.
- **No back and forth.** The host lowers the number at once and raises it
  only after the machine has had room for a few minutes.

If an offer arrives when the host can't take it, the host sends
[`work.decline`](hub-protocol/catalog-host-and-worker.md#op-host-21--workdecline-v-1)
for its active offer before claiming. The Hub records the decline and
reevaluates immediately for another eligible host. A late decline for an
expired or superseded offer leaves the work as it is.

If the earlier checks pass and the host sees a pause at the final check
before claiming, it skips the claim without sending a decline. After
resuming, it can retry the same offer if it is still open. An earlier check
that refuses the offer still sends its usual decline, for example when a
runner or sign-in is unavailable or the harness check fails. If another
batch arrives during the checks, the host can reread the interrupted offer
while still paused and decline it as `draining`. The Hub can make a new
offer after the host resumes.

The Hub uses the following rules for re-offer eligibility under
[#3698](https://github.com/jig-harness/jig/issues/3698).

| Reason given | This host gets the work again when |
| --- | --- |
| `no-capacity` | it regains room through higher usable slots or an ended attempt |
| `draining` | it resumes and has room |
| `account-wall` | the account constraint that prevented this work clears, through a reset or a repaired sign-in |
| any other | the work changes or the host starts again |

Another status alone never brings the work back. A host with room can still
lack the one account that this work needs.

When every host has declined, the work waits and shows the last reason.
With a single host the rule is the same, so an offer can't loop.

### One account on several hosts

While slots are counted per host, divide a shared account's capacity at
configuration time.

- Give each host sign-ins of its own where possible.
- Otherwise divide the account's slots between the hosts by hand, so that
  the sum stays within its limit.
- Never copy a sign-in that a client renews by itself. Two copies would
  invalidate each other.

Before claiming, the host uses the account evidence it has. A provider
refusal can establish a limit where no reading is available. [Lending slots
between hosts](hub-slot-pools.md) is **future** until a fixed split has
been shown to waste capacity.

### Repair rounds

The Hub prefers the last eligible host. The next eligible host can take
the round if the last host lacks room, declines or falls silent. A result
waiting for approval stays with the host that holds the patch and the
authority to publish it.

### Draining and lost hosts

- **Draining.** The operator pauses the host. It reports no usable slots,
  finishes what runs and keeps its leases. It is drained when it holds no
  attempt. A pause from the Hub is **future** and belongs to
  [#3586](https://github.com/jig-harness/jig/issues/3586). Even then the
  Hub only stops offering.
- **Lost.** The rules in [Starting point](#starting-point) stay, and [users see
  its effect on work](#when-a-host-is-gone). Health will show when contact
  was lost and which results the host holds. An administrator gets one notice.

### Fairness

- **Between repositories.** Automatic pickups build on the repository
  turn in [#4266](https://github.com/jig-harness/jig/pull/4266). A recorded
  offer advances the turn, which can start again after a restart.
- **Between teams.** **Future.** Team-level scheduling belongs to
  [#3586](https://github.com/jig-harness/jig/issues/3586). A group can
  dedicate hosts by limiting their grants to its repositories.

## Where work runs

An **[execution place](../GLOSSARY.md#execution-place)** is what a host
starts one agent in. The host has the enrolment, the sign-ins, the lease
and the right to publish. A coding agent receives only the model access
needed for its run. A [procedure](../GLOSSARY.md#jig-procedure) keeps the
stricter boundary in [ADR-0032](../docs/adr/ADR-0032-procedure-permissions.md).
Its check runs with isolated read-only inputs and without credentials or
network access. The host checks current approvals at launch and before
each send, and alone sends sanitized case material to an approved judge.

The Hub deals with hosts only. A host may offer several kinds of place and
picks one for each attempt, as it picks a runner.

| Place | Fits as | State |
| --- | --- | --- |
| Isolated process | A place on the host | Exists |
| Container | A place on the host | **Future**, first candidate |
| Virtual machine | A place on the host or on a machine it controls | **Future** |
| Task in [Agent Executor (AX)](../GLOSSARY.md#agent-executor) | A place in a cluster. One host stands for the cluster. | **Future** |
| [WebAssembly](../GLOSSARY.md#webassembly) sandbox | A place for one bounded tool, never for a coding agent, which needs a shell, Git and compilers | **Future** |

**A cluster can enroll as one host.** Its dispatcher enrolls once and
reports, say, 40 usable slots. The Hub needs no new idea for it. A host has
at most 200 slots in the protocol. A larger pool enrolls a second
dispatcher, which also limits what is lost when one stops.

Every place keeps these rules:

1. **The same order goes in and the same proposal comes out.** No lease
   and no credential of the Hub, the forge, the tracker or the host goes
   in. For a coding agent that requires a model sign-in, confine its
   access to that run. Procedure checks and judge sessions follow ADR-0032.
2. **The end is proven.** The host frees the slot when nothing of the
   attempt can run any more. For a remote place that means the place
   itself is gone. If the host can't tell, the slot stays taken.
3. **No retries of its own.** A place that restarts a task by itself could
   do the work twice.
4. **An isolation that can't be proven is not offered.** The host checks
   it at launch.

Extract a shared interface when a second kind of place is implemented.

### What the protocol needs now

After release, "adding even an optional field to a closed message requires
version negotiation" ([wire rules](hub-protocol/README.md#common-schema-and-wire-rules)).
So the fields with a known use go in before it:

| Message | Addition | Used by |
| --- | --- | --- |
| `host.status` | `usableSlots`, `limitedBy` (optional) | The choice of a host, Health |
| `work.result` | `executionMeta.place`, a short code such as `process` (optional) | The detail view |
| `work.show` | `ranOn` (optional) with the place code when known and a name that is null for a personal host the viewer may not see | The detail view |
| `host.capacity` | `limitedBy` again (optional), in the entry of a host the viewer may see | Health |

`limitedBy` and `place` use bounded codes. An unknown code has no effect
on scheduling or permissions. A viewer can omit a reason it cannot render.

All four additions are optional. Missing `usableSlots` keeps the existing
capacity calculation. Missing `limitedBy` leaves the reason blank. Missing
`executionMeta.place` leaves the place unknown and preserves result
handling. Missing `ranOn` leaves the detail line out. A present `ranOn`
with a null name renders “Ran on a personal host.”

During a mixed-version upgrade, send the new fields only to a reader that
accepts them. Install readers first or use the existing wire version and
tested package compatibility rules. A host keeps a legacy status and
result form for an older Hub. If support is unknown and status is refused
for the added fields, resend the legacy form. Preserve the existing
result replay rules and choose the result form before sending it. An older
viewer receives the legacy reply shape.

[`host.capacity`](hub-protocol/catalog-identity-and-sources.md#op-view-15--hostcapacity-v-1)
keeps its existing fleet scope. [`work.show`](hub-protocol/catalog-identity-and-sources.md#op-view-05--workshow-v-1)
is authorized by the
grant for that record. When it gains `ranOn`, document the shared-label
exception in the catalog and test it through the wire reply. A viewer
without fleet access gets only the shared display label and the place
code when known. A private host's name and all host IDs stay out of that
reply.

### What waits

| Left for later | Why it can wait |
| --- | --- |
| Routing hints on offers | Revisit repeated declines under the [hosted Hub routing rules](hosted-hub.md#routing-facts), using version negotiation for a field added after release. |
| Slots for each kind of place | One total is enough while one kind exists. |
| Processor and memory figures for the Hub | `limitedBy` says what an administrator must know. |
| Shared account slots | [Designed](hub-slot-pools.md), not yet needed. |
| Pausing and resuming a place | The [identity study](hub-workload-identity-research.md) lists what must be proven first. |

A later field needs a new message version. `host.hello` already carries
`protocolVersions[]`, so older hosts go on with the older one.

## Build order

Start after [#4266](https://github.com/jig-harness/jig/pull/4266),
[#4225](https://github.com/jig-harness/jig/pull/4225) and
[#4260](https://github.com/jig-harness/jig/pull/4260). Each step is one
pull request. Qualify with two enrolled hosts using distinct capacities.

| Step | What it does | Its test |
| --- | --- | --- |
| 1 | All new protocol fields. A host reports usable slots and what limits them, and the Hub counts with them. | With two hosts, one that reports fewer usable slots than it enrolled gets no more offers than that. An older host, Hub and viewer continue exchanging the messages they support. Each field can be omitted independently. |
| 2 | A host declines, and the Hub offers to the next one | Work that names a runner of the second host reaches it without waiting for the offer to expire. A single host that declines by its own settings isn't offered the work again. A status about another account leaves the decline in place. A repaired sign-in for the blocked account lets the host take the work. |
| 3 | A host keeps memory free. An administrator gets one notice for a silent host. | With a faked memory reading below the limit, the host claims nothing, the work keeps its try, and the other host takes it. A host stops: the notice comes once, and its card names the results it holds. |
| 4 | Names without upkeep. Users stop seeing hosts, and the detail says where work ran. | Each view is rendered for a user and an administrator. A viewer without fleet access gets a shared host's name on its record, and never a host ID or a personal host's name, on the page or in its data. An unnamed host gains a display name automatically. Concurrent approvals for the same name assign distinct names. |

After step 2, run the [two-host qualification](https://github.com/jig-harness/jig/issues/3807)
against the applicable criteria in [#4134](https://github.com/jig-harness/jig/issues/4134).

Future work starts with a container as the second place and the interface
it needs. Shared account slots, virtual machines, a cluster trial and a
WebAssembly sandbox for a bounded tool each wait for a demonstrated need.

## Left out

- **A scheduler that predicts.** The Hub doesn't estimate how long work
  takes or where it would run fastest. It has no measurements for that.
- **Moving running work.** An attempt stays where it started. A lost one
  starts again elsewhere.
- **Hosts the Hub starts and stops.** Growing a pool is the job of whatever
  runs the pool.
- **A native helper on the host**
  ([#3089](https://github.com/jig-harness/jig/issues/3089)). Reading free
  memory before a claim doesn't need one.
