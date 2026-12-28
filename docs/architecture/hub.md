# Hub architecture and access

If all execution hosts go offline, Relay can still show work and accept
authorized requests while the Hub is available. Launches wait for an eligible
host. If a host loses contact with the Hub, it cannot admit a new managed
launch or write. The local harness remains available for work outside managed
scope.

This guide describes the hosted Hub on `main`. In the earlier plugin
release (`v0.442.5`), the optional Hub shared reads and leases while each
local dispatcher decided what to start. Those outage and ownership rules
apply to that release.
See the [historical runbook](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/hub/README.md)
and the [plans for later expansion](../../design/post-hub-operations.md).

## Follow a pull request

![Relay sends requests to the Hub. The dispatcher launches an isolated worker. The publisher sends an admitted change to GitHub and the Hub verifies the result.](hub.svg)

[Explore the animated flows](hub-flows.html). Download the HTML and open it
locally to step through enrollment, pickup, repair, merge and a lost reply.

1. The Hub reads a bound source and reconciles deliveries with source facts.
   Relay can show a pull request before a dispatcher picks it up. Merge
   readiness depends on the exact head, base and required evidence.
2. The Hub offers eligible work to an enrolled dispatcher with a matching
   grant. The dispatcher checks local capacity and account limits before
   taking it. A claim reserves work and a separate admission permits launch.
3. An isolated worker returns a proposal. The dispatcher publisher holds the
   credential, checks the destination and admits each write through the Hub.
   Protected paths can require [publishing approval](../../packages/hub/README.md#publish-what-an-attempt-made).
4. The Hub compares results with current source facts and decides whether to
   offer another round. Relay shows pending decisions and fleet health within
   the viewer's grants. A push invalidates readiness evidence for the old head.

A dispatcher can share the Hub's machine under its own account and
supervisor. It uses the same enrollment as a remote host. The private
[connector](../../packages/hub/README.md#enrolling-a-connector) can report
observations under its own grant. Its scope covers source observations.

### Admission for each launch or write

A reservation holds conflicting work. At [effect admission](../../GLOSSARY.md#effect-admission)
the Hub rechecks the grant, stop, lease and revision, then durably records
permission for one action. The original invocation may use the receipt within
its deadline and after local checks. A stop before consumption blocks the
action. A stop after consumption blocks future admissions while the original
invocation may already be acting. A status lookup reports the outcome.
If the reply is lost, [reconcile the original action](../runbooks/hub.md#recover-managed-work).

## Who can act

| Actor | Scope |
| --- | --- |
| Viewer | A separate grant names repositories and capabilities for Relay, command-line or service access. A read grant exposes only its scoped data. |
| Dispatcher | Enrollment grants a host access to specific repositories and queues. Its local policy still controls capacity and execution. |
| Worker | An isolated checkout and a bounded task. The dispatcher publisher keeps the automation credentials. |
| Publisher | The approved destination and operation. Dashboard merges are off by default and require a viewer with `work.merge` and an enabled publisher. |
| Administrator | Source bindings, enrollment, grants and recovery. Each change uses its own administrative authority. |

[Operate the Hub](../runbooks/hub.md) for access and recovery. The
[expansion design](../../design/post-hub-operations.md) covers fleet reconciliation, persistent storage and pilot qualification.

## Implementation map

- [Protocol bindings](../../packages/protocol/src/bindings/) and
  [Hub server](../../packages/hub/src/server.ts) define who can call each route.
- [Source intake](../../packages/hub/src/intake/) and
  [drive rounds](../../packages/hub/src/program/rounds.ts) connect source facts
  to workflow decisions.
- The [publisher](../../packages/dispatcher/src/publisher/) verifies and
  sends changes. The [Hub protocol catalog](../../design/hub-protocol/catalog.md)
  defines admission and recovery across packages.
- The [SQLite workflow store](../../packages/hub/src/storage/connection.ts)
  applies decisions that the independent recovery log records first. The log
  can use [SQLite](../../packages/hub/src/recovery-log/sqlite.ts) or
  [PostgreSQL](../../packages/hub/src/recovery-log/postgres.ts).
