# Independent contract cases for the hosted hub

The hosted hub's validators, types and clients will be generated from one
set of reviewed inputs. Tests produced by the same generator would share
its mistakes: if the generator gets a field's type or a refusal wrong, a
test derived from it expects the same wrong answer and passes. These
cases are written by hand instead, from the protocol and workflow
documents, before consulting the corresponding handler. Each one says what a caller sends,
what the hub must answer, how its state must change and which effects
must not happen, so a handler that answers wrongly, changes the wrong
state or starts something it should not fails its case.

They serve the shared-contracts step of the
[build order](../hosted-hub.md#build-order), alongside the
[verification obligations](../hub-verification.md). They change nothing
in the shipped plugin. Each case is an
[independent contract case](../../GLOSSARY.md#independent-contract-case).

## What a case records

Each file under [`cases/`](cases/) holds the cases for one operation or
area, and an optional `given` state that every case in the file starts
from, beneath the case's own records.

| Field | What it holds |
| --- | --- |
| `operation` | The [registry](../hub-protocol/schemas/registry.json) operation, its version and its audience. |
| `workflows` | The [inventoried workflows](../hub-parity/workflows.json) that rely on it, as listed for the operation in the [operation-to-workflow mapping](operation-workflows.json). |
| `source` | The document and heading the expectation was written from. |
| `given`, `clockMs` | The hub's state before the request, as tables of records, and the controlled clock. |
| `caller`, `request` | Who sends it and the message. A route selects a suboperation or names a retired endpoint. Webhook calls carry the native body and assume the authentication layer has supplied its verification result. |
| `expect.status`, `expect.reply` | The answer: every field, its value and its type. A value the hub chooses is matched by `{ "$type": … }` or `{ "$pattern": … }`; adding `"$as": "<name>"` requires every value matched under that name to be the same, so a reply and the record it describes carry one identifier. |
| `expect.state` | Every record the request changes, as `table/key` and the record afterwards. Any other change fails. A stored hex digest can be matched against the SHA-256 of an earlier bound string using `{ "$sha256Of": "name" }`. |
| `expect.effects`, `expect.forbidden` | The effects in order (recovery-log appends, feed events), and the effect kinds that must never happen. |
| `catches` | The deliberate faults this case must catch. |

Matching is closed: an unexpected field, a coerced type (`"5"` for `5`),
an unexpected state change or an extra effect fails the case.

Duty replies and their delivered events also check the expected values against
the wire schemas. A matcher must establish the field's constraints. Use a
literal for fixed fields, and an anchored ASCII character class with a
repetition bound for hub-chosen strings with length or character constraints.
If the verifier cannot establish a matcher's domain, it reports the matcher
and its location.

## What keeps the cases independent

- Nothing in a case is generated or copied from a generator's output. The
  schemas are generator inputs, so the cases check against them rather
  than derive from them: each request must pass its operation's request
  schema (a case expecting `invalid-request` must fail it), and each reply
  the subject gives must pass the reply schema. A contract change that
  breaks a handwritten request fails that case.
- The cases are not part of the
  [contract input set](../hub-protocol/contract-inputs.json), so changing
  the contract never rewrites them.
- The [judge](../../tools/design/hub-contract/judge.ts) that compares a
  subject's answer with a case knows nothing about any operation.

## Deliberate faults

Each case suite must show it catches these deliberate changes to the
subject. Each change is one rule broken in one place:

| Fault | The change | What must fail |
| --- | --- | --- |
| `grant` | Authorize on any enabled grant, whatever its revision or scope (the stale-launch race in [how to replay a failure](../hub-verification.md#how-to-replay-a-failure)). | Claims, consumes and holds under a superseded grant or outside the caller's scope. |
| `field-type` | Write integer counters in replies as decimal strings. | Every reply that carries a counter. |
| `refusal` | Skip the replay guard. | A second consume of one reservation, a reused key, a repeated claim or hold. |
| `transaction` | Apply a decision's writes before its last check and keep them when that check refuses. | Refused writes on stale evidence, a missing scan page or an already consumed reservation. |
| `protocol` | Ignore the viewer's offered protocol versions. | A hello without a supported version. |
| `cursor` | Permit a host checkpoint to rewind or send the commit cursor in a partial viewer batch. | A delayed acknowledgment and an intermediate batch part. |
| `exclusivity` | Release the reservation's lock on escalation. | An uncertain write after lease expiry. |

The verifier runs every case against the subject with each fault switched
on, fails when a case that names the fault still meets its expectation
(a reply that only breaks its schema does not count), and fails when a
fault is named by no case.

## The subject

A [stand-in subject](../../tools/design/hub-contract/stand-in.ts) answers
from the catalog's rules and carries the fault switches. Its handlers,
including the [cutover decisions](../../tools/design/hub-contract/cutover-subject.ts),
are mounted through the [test-only route skeleton](../hub-controllers/README.md),
which is the subject: a route the registry does not list, such as a retired
legacy route, answers `not-found` because nothing is registered there. For
the cases the skeleton routes by the registry and checks that a reply's kind
is one the route declares and that its status goes with it, not its fields.
The generator stays out of this fast check, and the judge sees a faulty field
as the handler wrote it. Each real
subject reports its state through the same tables, and the cases and the
judge stay unchanged.

## How to check them

```sh
bun tools/design/verify-hub-contract-cases.ts
bun test tools/design/verify-hub-contract-cases.test.ts
```

Owner duty cases poll `host.feed` and name the duty signature in their
operation. The verifier checks the request and batch against the feed schema
and requires the expected batch to contain the named duty. The maintenance
case checks all five maintenance deliveries in the schema. Each case checks
which offers actually reach the host.

The command checks each case's mapping (operation, version, audience,
workflows against the [operation-to-workflow mapping](operation-workflows.json)
and source heading), its request against the contract, its run
against the stand-in and the faults, and prints which cases each
fault fails with the elapsed time. `--json` prints the same summary as
JSON, including the time to the first failure.
