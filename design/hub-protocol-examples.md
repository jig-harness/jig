# A conflict repair through the hosted hub

A worker prepares a patch for pull request 7 in `sample/widgets`.
Follow the repair from the first sign of a conflict to the refused push.

These are Stage 1 illustrative bodies for the [hosted hub proposal](hosted-hub.md).
The authoritative Stage 2 protocol specification now lives in
[design/hub-protocol/](hub-protocol/README.md) (with full annotated end-to-end
traces in [design/hub-protocol/traces.md](hub-protocol/traces.md) and verified
schemas/fixtures under `design/hub-protocol/schemas/` and
`design/hub-protocol/fixtures/`). In Stage 2, transport and authentication
context (`instanceId`, `credentialId`, `incarnation`, `authorityGeneration`,
`recoveryEpoch`) moves exclusively into `RFC 9421` HTTP headers, top-level
bare `revision` moves into explicitly named payload sequence fields
(`evidenceRevision`, `hostSampleSeq`, `requestRevision`, `streamSeq`), and
`leaseId` is enforced at the dispatcher/harness boundary and never passed to
the local worker. Once `packages/protocol` is built, its generated examples
will replace this illustrative walkthrough.
Assume authenticated peers with compatible versions. The examples below omit
routes, headers, proofs, credentials and the contents of local artifacts.
The receiver checks identity and scope independently of the body.

Each message has a kind, schema version `v` and stable message `id`.
Read `revision` within the named subject and source incarnation only.
A [cursor](../GLOSSARY.md) marks a subscriber's progress.
The [field naming rules](hub-interfaces.md#field-names-and-operation-names)
apply inside `payload` too. A receiver rejects `work_id` in place of `workId`.

## What changed

**Tracker connector → hub.** An existing link ties issue `i9` in the
connector's assigned namespace to pull request `p7` in repository `repo3`
on forge `f1`. The connector confirms the issue has no assignee. Omitting
`assignee` would leave that fact unknown.

```json
{
  "kind": "tracker.observed", "v": 1, "id": "m1", "revision": 12,
  "payload": {
    "issueId": "i9", "state": "open", "priority": 1, "assignee": null,
    "sourceUpdatedAtMs": 1797415190000, "observedAtMs": 1797415200000
  }
}
```

**Hub → dispatcher.** The base branch moves. The hub immediately clears
the old merge command and rank and asks the forge for a new comparison.
The dispatcher saves the affected target and revision before advancing
its own cursor.

```json
{
  "kind": "pr.changed", "v": 1, "id": "m2", "revision": 81,
  "payload": {
    "forgeId": "f1", "repoId": "repo3", "pullId": "p7",
    "fields": ["base", "mergeability"]
  }
}
```

**Hub → phone.** The forge confirms the conflict. The phone resumes
its [viewer feed](../GLOSSARY.md#viewer-feed) from `vBk` under the same
grant. It clears stale actions, updates Work and removes the Merge row
together, then saves `vQm`. Issue `i9` remains open.

```json
{
  "kind": "viewer.batch", "v": 1, "id": "m3", "revision": 205,
  "payload": {
    "fromCursor": "vBk", "cursor": "vQm", "grantRevision": 5,
    "grantExpiresAtMs": 1797418800000,
    "updates": [
      { "view": "work", "rowId": "row7", "pullId": "p7",
        "issueId": "i9", "status": "conflict" }
    ],
    "removals": [{ "view": "merge", "rowId": "row7" }]
  }
}
```

## Who can try again

**Operator → hub.** The managed drive already has permission to run.
Its first repair attempt failed and ended without a push. The operator
uses the [command-line retry](hub-interfaces.md#the-local-cli-as-a-hub-client)
for work `w7`. These are just the operation arguments, also usable through
the [private tools](hub-interfaces.md#private-tools-and-work-requests).

```json
{
  "workId": "w7", "expectedRevision": 42, "idempotencyKey": "retry-w7-r42"
}
```

**Hub → operator.** The hub records the request for another evaluation.
Revision 1 belongs to request `r9`. The receipt promises no launch.

```json
{
  "kind": "request.recorded", "v": 1, "id": "m4", "revision": 1,
  "payload": { "requestId": "r9", "workId": "w7", "expectedRevision": 42 }
}
```

**Dispatcher → hub.** Host `h3` reports a free slot. Sample 18 replaces
earlier samples from this host incarnation. Renewals run independently.

```json
{
  "kind": "host.status", "v": 1, "id": "m5", "revision": 18,
  "payload": { "incarnation": "boot6", "freeSlots": 1, "running": [] }
}
```

**Dispatcher → hub.** The hub offers `w7` after evaluating generation 76.
The [evidence](hosted-hub.md#what-makes-work-eligible) remains at revision 42.
The hub binds offer `o4` to host `h3`, incarnation `boot6` and that
host's [grant revision](../GLOSSARY.md#grant-revision) 9. The viewer's
revision 5 belongs to a different grant. The host checks the selected
tools and reserves capacity before claiming.

```json
{
  "kind": "work.claim", "v": 1, "id": "m6", "revision": 42,
  "payload": { "workId": "w7", "evaluationGeneration": 76, "offerId": "o4" }
}
```

**Hub → dispatcher.** The hub checks the authenticated host against
`o4`. In one transaction it verifies that the offer is current and
revision 9 is still enabled, then grants attempt 2. The
[authority generation](../GLOSSARY.md#authority-generation) identifies
the coordinator.

```json
{
  "kind": "work.granted", "v": 1, "id": "m7", "revision": 42,
  "payload": {
    "replyTo": "m6", "workId": "w7", "attempt": 2, "snapshotId": "s8",
    "hostId": "h3", "incarnation": "boot6", "grantRevision": 9,
    "authorityGeneration": 4, "leaseId": "l2", "expiresAtMs": 1797415560000
  }
}
```

## Why the patch stays local

**Dispatcher → local worker.** The host verifies the source facts and
claims, records launch intent and obtains [separate admission](hosted-hub.md#who-may-publish)
for this launch. It passes a scoped snapshot and this
[work order](../GLOSSARY.md#work-order) to the harness. The host keeps
the live grant and credentials.

```json
{
  "kind": "conflict.resolve", "v": 1, "id": "m8", "revision": 42,
  "payload": {
    "workId": "w7", "attempt": 2, "authorityGeneration": 4, "snapshotId": "s8",
    "forgeId": "f1", "repoId": "repo3", "pullId": "p7",
    "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "baseSha": "cccccccccccccccccccccccccccccccccccccccc",
    "allowedOutputs": ["patch", "evidence"]
  }
}
```

**Worker → dispatcher.** The worker returns references to local outputs.
The dispatcher checks the binding to the order and retains the result
until the hub acknowledges it.

```json
{
  "kind": "conflict.proposed", "v": 1, "id": "m9", "revision": 42,
  "payload": {
    "replyTo": "m8", "workId": "w7", "attempt": 2, "authorityGeneration": 4,
    "snapshotId": "s8", "patchId": "patch3", "evidenceId": "test5"
  }
}
```

**Trusted host publisher → hub.** After rechecking the target, the
publisher reserves a push of `patch3` against the original head. It
asks the hub to consume permission for that exact push.

```json
{
  "kind": "effect.consume", "v": 1, "id": "m10", "revision": 42,
  "payload": {
    "workId": "w7", "attempt": 2, "authorityGeneration": 4, "leaseId": "l2",
    "reservationId": "push6", "invocationId": "inv8", "grantRevision": 9
  }
}
```

**Hub → publisher.** A person pushes first. The hub records the changed
head and supersedes `w7` at revision 43 before deciding the request.
The publisher receives a refusal and sends nothing to the forge.

```json
{
  "kind": "effect.refused", "v": 1, "id": "m11", "revision": 43,
  "payload": {
    "replyTo": "m10", "workId": "w7", "attempt": 2, "reservationId": "push6",
    "expectedRevision": 42, "code": "stale-revision",
    "currentHeadSha": "dddddddddddddddddddddddddddddddddddddddd"
  }
}
```

If the hub instead admitted the push but the reply to `effect.consume`
was lost, the publisher could only [check status and reconcile](hosted-hub.md#who-may-publish).
A duplicate never returns usable permission. The operation retains
exclusive ownership until the outcome is known.

If the operator loses the reply for the retry request, repeating it
after an access check returns receipt `r9`. Changing the arguments
under that [idempotency key](../GLOSSARY.md#idempotency-key) fails with
`key-reused`. A new key expecting revision 42 fails with `stale-revision`.
None of these calls starts an attempt or permits a push.

## Review

On 2026-12-16 an independent Codex reviewer examined the exchange
and its agreement with the interface design at
`78b5389f98599251c5cc3dcbd5486edd6d833ec4`.
