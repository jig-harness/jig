# Hosts as capacity: design

**What problem this solves.** A team adds a second machine because it
wants more work done at once. From then on the Hub has to pick a machine
for each piece of work, and people start to see machine names they never
asked for. Today the Hub picks by counting slots. It doesn't know that a
machine is paused, short of memory or without a working account. This
design lets a machine say how much it can take, gives the work to one that
can take it, and keeps machines out of sight for everyone who doesn't run
them.

This proposal extends [plan item 49](plan.md#49-the-hub-a-shared-control-plane-for-many-dispatchers)
and [the hosted hub](hosted-hub.md). It changes no decision record. A part
marked **future** has not been tried and is not planned in the steps.

In this page a **host** is an enrolled machine with its
[dispatcher](../GLOSSARY.md). A **user** is a viewer without fleet access.
An **administrator** holds `fleet.read` and a fleet scope that covers the
host.

## What is decided already

- [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md):
  "The host chooses accounts, keeps execution credentials and enforces
  local policy, capacity and checks at the source." Also: "Hosts call the
  hub; the hub calls no host."
- [ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md),
  on a host that died: "its leases lapse, so the hub grants its work to
  another host".
- [ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md):
  the session runtime "keeps meaning where a session runs", apart from
  which agent program runs in it.
- [The hosted hub](hosted-hub.md#routing-facts): "The work offer carries no
  routing facts." If hosts with different accounts decline the same work
  repeatedly: "The remedy is a routing hint on the offer."
- [Workload identity](hub-workload-identity-research.md#run-a-full-coding-environment),
  on cluster runtimes: "Both options introduce another scheduler. Keep
  admission, budgets, retry decisions and settlement with Jig."

A maintainer decided these questions of this design on 2026-12-21:

1. Whoever may read a record sees the name of the shared host it ran on. A
   personal machine shows as "a personal host".
2. An address never stands in for a name, and
   [nobody has to maintain names](#names-without-upkeep).
3. The Hub gets no processor or memory figures. The host uses them itself,
   and an administrator reads "limited by load".
4. A repair round prefers its last host and doesn't wait for it.
5. Two hosts use one account with separate sign-ins, or with its slots
   divided by hand. Lending slots comes later, if a fixed split wastes
   capacity.
6. The [optional fields](#what-the-protocol-needs-now) go into the protocol
   before its release.

## What exists

| Part | Today | Where |
| --- | --- | --- |
| Choosing a host | Its grant names the repository, it asked for its feed in the last two minutes, and it has a free slot. The host of the work's last attempt is preferred, then the one with the most free slots. | [host-choice.ts](../packages/hub/src/program/host-choice.ts) |
| Free slots | Enrolled slots less open attempts and unclaimed offers. The host's own count is read only when none of its runners can start. | [host-load.ts](../packages/hub/src/storage/host-load.ts) |
| Choosing a runner | The host picks an account and model by stage, tier, weight and cap. | [runner-choice.ts](../packages/dispatcher/src/host/runner-choice.ts) |
| Host status | Slots, running attempts, accounts at their limit, and work no runner takes, with the reason. | [status.ts](../packages/dispatcher/src/host/status.ts) |
| Lost host | The attempt ends a minute after its five-minute lease. An issue gets its try back once. A result that waits for approval stays with its host. | [lapse.ts](../packages/hub/src/storage/lapse.ts) |
| Where the agent runs | A process in [bubblewrap](https://github.com/containers/bubblewrap), on Linux only. | [isolation.ts](../packages/harness/src/isolation.ts) |
| Name | Each host sends a label when it joins. The default is the machine's own name, and nothing checks whether another host has it. No viewer sees it yet ([#3991](https://github.com/jig-harness/jig/issues/3991)). | [enrollment/cli.ts](../packages/dispatcher/src/enrollment/cli.ts) |

Several hosts show these gaps:

1. **A paused host still gets offers.** It keeps asking for its feed, so
   the Hub counts it as present. The offer waits there for ten minutes and
   can then go to the same host again.
2. **Accounts at their limit still count as free slots**, as long as one
   runner of the host works.
3. **Work that no runner of a host takes stays with that host.** The Hub
   shows the reason to an administrator and doesn't use it. No program
   sends or answers `work.decline`, which the protocol defines.
4. **Nothing looks at memory.** A host claims while a slot is free, however
   busy the machine is with other work.
5. **One repository can hold back the others.** The evaluator can take
   turns between repositories, but the pickup pass never gives it the
   previous turn. With one slot freeing at a time, the evaluator chose all
   four issues of the first repository before the first of the second.
   With the turn passed on, both got their share.

[#4266](https://github.com/jig-harness/jig/pull/4266) closes gaps 1, 2 and 5
with the messages that exist, and lets an automatic offer lapse after a
minute when several hosts serve the repository. Gaps 3 and 4 remain.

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

- **The name is a label, never an address.** The Hub often sees only the
  address of a tunnel or proxy, which would be the same for several hosts.
- **A shared host's name goes with the record.** Whoever may read the work
  may read the name of the shared host it ran on. They get no host ID,
  slots, status or other work of that host.
- **A personal host stays private.** A user reads "Ran on a personal host".
  Its name is for its owner and administrators.
- **A user never needs a host to act.** Dispatch, approval, stop and retry
  name the work.

### Names without upkeep

A large organization can't be asked to name every machine, so a host that
joins without a name gets one. The Hub settles it when the host is
approved, because only the Hub knows which names are taken:

| The host joins with | Its name |
| --- | --- |
| A name of its own, given or the machine's | That name |
| A name that another enrolled host has | A short generated one, such as `host-k7m2` |
| No name, or a machine name that says nothing: `localhost`, a container's ID, a name made from an address | A short generated one |
| A pool name, written `builders-#` | The pool name with the next number: `builders-1`, `builders-2` |

- A generated name is random. It isn't cut from the host ID, which users
  don't get.
- The host keeps its name when it restarts. It also gets it back when it
  joins again with the same key, unless another host took it meanwhile.
- An administrator may change a name at any time and never has to. A name
  that another enrolled host has is refused.
- A name is free again once its host has left, so a machine that is
  installed anew gets its old name back. Pool numbers aren't used twice.
- The pool name travels in the label that a host already sends. It needs no
  new field, and it only names hosts: the Hub still chooses between them one
  by one.

### When a host is gone

A user follows the work, so a host that went away changes little for them:

| The work | What a user sees |
| --- | --- |
| Ended there | "Ran on *name*" stays, with the last name the host had. It doesn't say that the host is gone. |
| Was running there | "Running" until the attempt has lapsed, then "Waiting" as after any lost attempt. The detail names the host of the last attempt. |
| Has a result there that waits for approval | "This result can't be published until its host is back", and the offer to stop the work |
| Ran on a host the Hub has no record of | No line |

An administrator also sees that the host is silent, and since when, or that
it has left.

## Scheduling

### What a host says

The host turns everything it knows into one number: how many agents it
would run at the same time right now. These are its **usable slots**. The
Hub never reads processor or memory figures and has no opinion on them.
That keeps the decision at the host, and it works the same for a laptop
and for a cluster.

| Fact | How it reaches the Hub |
| --- | --- |
| Most attempts it may hold | Enrolled slots, approved by an administrator. Exists. |
| Usable slots | New in `host.status`: `usableSlots`, 0 to 200 |
| Why there are fewer than usual | New in `host.status`: `limitedBy`, a short code such as `paused`, `draining`, `load` or `accounts` |
| Processor and memory | Stay on the host. They lower the usable slots. |
| Repositories | The grant. Exists. |
| Kinds of work and tools | The host declines what no runner takes. Declared lists are **future**. |
| Isolation it offers | A word in `capabilities[]` of `host.hello`, which exists and is sent empty. **Future**, once there are two kinds. |
| Accounts | Only that one is at its limit, by the name the operator gave it. Never a sign-in or an identity. |

The host sends a status when the number changes, not on a timer. Each
status is a stored decision and wakes the pickup pass.

### How the Hub chooses

1. Keep the hosts whose grant names the repository, that asked for their
   feed lately, and that have not declined this work.
2. Keep those with room. Room is the smaller of *enrolled slots less open
   attempts* and *usable slots less running agents*, less the offers not
   claimed yet. An attempt whose result waits for approval counts as open,
   not as running. The Hub counts both itself, so an old status can't make
   it count an attempt twice.
3. Take the host of the work's last attempt if it is still in the list.
4. Otherwise take the one with the most room, as today.

A host that sends no `usableSlots` is counted by what it does report. No
setting for preferred hosts is needed: an operator who wants less work on a
machine gives it fewer slots.

### When load counts, and how a host refuses

A host checks its load **before it claims**. A claim uses up the work's
one try, and giving the lease back doesn't return it. So a host never
claims first and looks at its memory afterwards.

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

If an offer arrives when the host can't take it, the host answers
`work.decline`. The Hub then offers the work to the next host at once. This
answers [#3698](https://github.com/jig-harness/jig/issues/3698):

| Reason given | This host gets the work again when |
| --- | --- |
| `no-capacity`, `draining` | its usable slots rise or one of its attempts ends |
| `account-wall` | one of the account limits it had reported when it declined is over |
| any other | the work changes or the host starts again |

Another status alone never brings the work back. A host with room can still
lack the one account that this work needs.

When every host has declined, the work waits and shows the last reason.
With a single host the rule is the same, so an offer can't loop.

### One account on several hosts

Today every host counts its own slots, so two hosts could together start
more than an account allows. Until that is solved:

- Give each host sign-ins of its own where possible.
- Otherwise divide the account's slots between the hosts by hand, so that
  the sum stays within its limit.
- Never copy a sign-in that a client renews by itself. Two copies would
  invalidate each other.

Each host reads the account's limit before it claims. Where a limit can't
be read, each host learns it from one refused run. Lending slots between
hosts is [designed already](hub-slot-pools.md) and stays **future** until a
fixed split has been shown to waste capacity.

### Repair rounds

The Hub prefers the last host and never waits for it. An attempt's
directory is deleted when the attempt ends, and dependencies are installed
in an empty home. What the last host still has is its clone, so another
host only has to fetch a little more. If hosts keep a warm cache one day,
the same preference already serves it.

The round goes elsewhere at once when the last host has no room, declines
or is silent. One thing can't move: a result that waits for approval. Only
the host that holds it can publish it.

### Draining and lost hosts

- **Draining.** The operator pauses the host. It reports no usable slots,
  finishes what runs and keeps its leases. It is drained when it holds no
  attempt. A pause from the Hub is **future** and belongs to
  [#3586](https://github.com/jig-harness/jig/issues/3586). Even then the
  Hub only stops offering.
- **Lost.** The rules in [What exists](#what-exists) stay, and [users see
  little of it](#when-a-host-is-gone). New: Health says since when the host
  is silent and which results it holds, and an administrator is told once.

### Fairness

- **Between repositories.** The evaluator's turn passes from one pickup pass
  to the next, and only offers a host received count. The turn may start
  again after a restart.
- **Between teams.** **Future.** The Hub knows no teams yet
  ([#3586](https://github.com/jig-harness/jig/issues/3586)). A team that
  needs capacity of its own can have a host whose grant names only its
  repositories, which works today.

## Where work runs

An **[execution place](../GLOSSARY.md#execution-place)** is what a host
starts one agent in. The host has the enrolment, the sign-ins, the lease
and the right to publish. The place gets at most the one model sign-in its
agent can't work without. It is the managed counterpart of the session
runtime.

The Hub deals with hosts only. A host may offer several kinds of place and
picks one for each attempt, as it picks a runner.

| Place | Fits as | State |
| --- | --- | --- |
| Isolated process | A place on the host | Exists |
| Container | A place on the host | **Future**, first candidate |
| Virtual machine | A place on the host or on a machine it controls | **Future** |
| Task in [Agent Executor (AX)](../GLOSSARY.md#agent-executor) | A place in a cluster. One host stands for the cluster. | **Future**. AX announces breaking changes before a stable release. |
| [WebAssembly](../GLOSSARY.md#webassembly) sandbox | A place for one bounded tool, never for a coding agent, which needs a shell, Git and compilers | **Future** |

**A pool is one host.** A dispatcher in front of a cluster enrolls once and
reports, say, 40 usable slots. The Hub needs no new idea for it. A host has
at most 200 slots in the protocol. A larger pool enrolls a second
dispatcher, which also limits what is lost when one stops.

Every place keeps these rules:

1. **The same order goes in and the same proposal comes out.** No lease
   and no credential of the Hub, the forge, the tracker or the host goes
   in. The model's sign-in goes in only for an agent program that reads it
   itself, as now.
2. **The end is proven.** The host frees the slot when nothing of the
   attempt can run any more. For a remote place that means the place
   itself is gone. If the host can't tell, the slot stays taken.
3. **No retries of its own.** A place that restarts a task by itself could
   do the work twice.
4. **An isolation that can't be proven is not offered.** The host checks
   it at the start, as it does now.

The harness's isolation already has this shape for one kind. The interface
is extracted with the second kind, not before it.

### What the protocol needs now

After release, "adding even an optional field to a closed message requires
version negotiation" ([wire rules](hub-protocol/README.md#common-schema-and-wire-rules)).
So the fields with a known use go in before it:

| Message | Addition | Used by |
| --- | --- | --- |
| `host.status` | `usableSlots`, `limitedBy` (optional) | The choice of a host, Health |
| `work.result` | `executionMeta.place`, a short code such as `process` (optional) | The detail view |
| `work.show` | `ranOn` (optional): the place, and the host's name, or null for a personal host the viewer may not see | The detail view |
| `host.capacity` | `limitedBy` again (optional), in the entry of a host the viewer may see | Health |
| `host.hello` | No new field. The Hub ignores a word in `capabilities[]` that it doesn't know. | Any later place |

`limitedBy` and `place` are codes with a fixed form, not closed lists. A
new kind of place then needs no new message version, and a page that
doesn't know a code shows it as it is.

A new host may talk to an older Hub during an upgrade. A Hub that refuses
the new fields gets the same status without them.

For a viewer with no fleet scope,
[`host.capacity`](hub-protocol/catalog-identity-and-sources.md#op-view-15--hostcapacity-v-1)
says that "no host existence is disclosed". That stays. `ranOn` is the one
exception, and the catalog says so: it names the shared host of a record
that the viewer may already read.

### What waits

| Left for later | Why it can wait |
| --- | --- |
| What a work needs, on the offer | A decline finds the right host. Add it when declines are frequent. |
| Slots for each kind of place | One total is enough while one kind exists. |
| Processor and memory figures for the Hub | `limitedBy` says what an administrator must know. |
| Shared account slots | [Designed](hub-slot-pools.md), not yet needed. |
| Pausing and resuming a place | The [identity study](hub-workload-identity-research.md) lists what must be proven first. |

A later field needs a new message version. `host.hello` already carries
`protocolVersions[]`, so older hosts go on with the older one.

## Build order

Three pull requests are under way: host names and slots in Health
([#3991](https://github.com/jig-harness/jig/issues/3991)), account budgets
([#4223](https://github.com/jig-harness/jig/issues/4223)), and the turns,
paused hosts and shorter offers of
[#4266](https://github.com/jig-harness/jig/pull/4266). The steps build on
them. Each step is one pull request. The first ones make two real hosts
useful: one that people also work on, and one with many idle cores.

| Step | What it does | Its test |
| --- | --- | --- |
| 1 | All new protocol fields. A host reports usable slots and what limits them, and the Hub counts with them. | With two hosts, one that reports fewer usable slots than it enrolled gets no more offers than that. An older host and an older Hub work on as before. |
| 2 | A host declines, and the Hub offers to the next one | Work that names a runner of the second host reaches it without waiting for the offer to expire. A single host that declines by its own settings isn't offered the work again. Nor is one that declines for an account and then reports room on another. |
| 3 | A host keeps memory free. An administrator gets one notice for a silent host. | With a faked memory reading below the limit, the host claims nothing, the work keeps its try, and the other host takes it. A host stops: the notice comes once, and its card names the results it holds. |
| 4 | Names without upkeep. Users stop seeing hosts, and the detail says where work ran. | Each view is rendered for a user and an administrator. A viewer without fleet access gets a shared host's name on its record, and never a host ID or a personal host's name, on the page or in its data. Two hosts that join with one name end up with two. |

After step 2 the two hosts go through the [two-host
qualification](https://github.com/jig-harness/jig/issues/3807), which also
closes the open criteria of
[#4134](https://github.com/jig-harness/jig/issues/4134).

**Future**, in this order and each only when someone needs it: a container
as the second place, with the interface it brings; shared account slots; a
virtual machine; a trial of a cluster behind one host; a WebAssembly
sandbox for one bounded tool.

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
