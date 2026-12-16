# Hosted Hub Protocol — Annotated Transition Traces

This document walks through five end-to-end protocol traces. Every trace states
what each side knows, where the durable commit point sits, what side effects are
allowed, and how lost replies or crashes settle without violating exclusivity.
Every JSON message block below is tagged with its target JSON Schema definition
and validated automatically by `tools/design/verify-hub-protocol.ts`.

---

## Trace 1: Conflict repair end-to-end (success and concurrent human push)

**Scenario:** A human pushes to `main`, making PR `p7` (`workId: "w7"`,
`repo: "acme/app"`, branch `jig/feat-7`) conflicted at `evidenceRevision: 81`.
Dispatcher host `h1` (`hostId: "11111111111111111111111111111111"`,
`incarnation: "inc-20261216-01"`) claims the offer, launches a proposal-only
worker, records its proposal, reserves and consumes `git.push`, and either
completes with `confirmed-applied` (Branch A) or stops cleanly after a
concurrent human push to `jig/feat-7` advances `evidenceRevision` to `82`
(Branch B).

### Step 1 (`m1`): Hub pushes change hint and offer on host feed (`OP-HOST-01`)

- **Hub durable state:** `p7` recorded at `evidenceRevision: 81` (`mergeableState: "dirty"`), `evaluationGeneration: 12`, offer `0f0f...0001` valid for 45 seconds.
- **Allowed effect:** None yet; the host has not claimed `w7`.

<!-- schema: host.schema.json#/$defs/hostBatchReply -->
```json
{
  "kind": "host.batch",
  "v": 1,
  "id": "hb-001",
  "replyTo": "hf-001",
  "payload": {
    "cursor": "cur_host_h1_g4_s902",
    "grantRevision": 4,
    "grantExpiresAtMs": 1765910000000,
    "serverTimeMs": 1765900001000,
    "events": [
      {
        "kind": "pr.changed",
        "v": 1,
        "id": "ev-901",
        "payload": {
          "streamSeq": 901,
          "repo": "acme/app",
          "prNumber": 7,
          "workId": "w7",
          "evidenceRevision": 81,
          "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "mergeableState": "dirty"
        }
      },
      {
        "kind": "work.offered",
        "v": 1,
        "id": "ev-902",
        "payload": {
          "streamSeq": 902,
          "offerId": "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0001",
          "workId": "w7",
          "repo": "acme/app",
          "actionKind": "conflict.resolve",
          "evidenceRevision": 81,
          "evaluationGeneration": 12,
          "grantRevision": 4,
          "offerExpiresAtMs": 1765900046000
        }
      }
    ]
  }
}
```

### Step 2 (`m2`): Host acknowledges cursor after persisting locally (`OP-HOST-02`)

<!-- schema: host.schema.json#/$defs/hostAckRequest -->
```json
{
  "kind": "host.ack",
  "v": 1,
  "id": "ack-902",
  "payload": {
    "streamSeq": 902,
    "cursor": "cur_host_h1_g4_s902"
  }
}
```

### Step 3 (`m3`–`m4`): Host claims `w7` and receives `work.granted` (`OP-HOST-04`)

- **Durable commit point:** Work partition validates offer, revision `81`, generation `12`, grant `4`, and branch exclusivity, appends the decided claim to the recovery log, and commits lease `1e1e...0001` (`attempt: 3`).
- **Lost-reply safety:** Replaying `work.claim` with the same `idempotencyKey` while `leaseId` is still live returns `work.granted` with `replayed: true`.

<!-- schema: host.schema.json#/$defs/workClaimRequest -->
```json
{
  "kind": "work.claim",
  "v": 1,
  "id": "claim-w7-a3",
  "payload": {
    "idempotencyKey": "claim:w7:0f0f0f0f0f0f0f0f0f0f0f0f0f0f0001",
    "offerId": "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0001",
    "workId": "w7",
    "expectedEvidenceRevision": 81,
    "evaluationGeneration": 12,
    "grantRevision": 4
  }
}
```

<!-- schema: host.schema.json#/$defs/workGrantedReply -->
```json
{
  "kind": "work.granted",
  "v": 1,
  "id": "grant-w7-a3",
  "replyTo": "claim-w7-a3",
  "payload": {
    "instanceId": "hub-prod-eu1",
    "hostId": "11111111111111111111111111111111",
    "incarnation": "inc-20261216-01",
    "authorityGeneration": 7,
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "leaseExpiresAtMs": 1765900122000,
    "evidenceRevision": 81,
    "evaluationGeneration": 12,
    "grantRevision": 4,
    "serverTimeMs": 1765900002000,
    "replayed": false
  }
}
```

### Step 4 (`m5`–`m6`): Launch admission and mandatory `launch-started` confirmation (`OP-EFF-01`, `OP-EFF-02`, `OP-EFF-04`)

1. Host calls `effect.reserve` (`effectKind: "launch"`), writes `(reservationId, invocationId)` to its local write-ahead journal, and calls `effect.consume`.
2. Hub admits the launch (`possibly-started`) and returns the signed admission receipt.
3. Host hands the work order to the harness (without `leaseId`) and reports `effect.reconcile` (`confirmed-applied` with `launch-started`), moving the launch effect to `running` while holding exclusivity until terminal exit.

<!-- schema: effects.schema.json#/$defs/effectReserveRequest -->
```json
{
  "kind": "effect.reserve",
  "v": 1,
  "id": "res-launch-w7-a3",
  "payload": {
    "idempotencyKey": "reserve:w7:3:launch",
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "grantRevision": 4,
    "expectedEvidenceRevision": 81,
    "effectKind": "launch",
    "effectDigest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "target": {
      "workflow": "conflict.resolve",
      "model": "claude-sonnet-4-6",
      "workspaceDigest": "sha256:2222222222222222222222222222222222222222222222222222222222222222"
    }
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectConsumeRequest -->
```json
{
  "kind": "effect.consume",
  "v": 1,
  "id": "con-launch-w7-a3",
  "payload": {
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "grantRevision": 4,
    "expectedEvidenceRevision": 81,
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001"
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectAdmittedReply -->
```json
{
  "kind": "effect.admitted",
  "v": 1,
  "id": "adm-launch-w7-a3",
  "replyTo": "con-launch-w7-a3",
  "payload": {
    "instanceId": "hub-prod-eu1",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001",
    "effectKind": "launch",
    "effectDigest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    "hostId": "11111111111111111111111111111111",
    "incarnation": "inc-20261216-01",
    "authorityGeneration": 7,
    "grantRevision": 4,
    "admittedAtMs": 1765900003500,
    "receiptExpiresAtMs": 1765900123500,
    "evidenceDeadlineAtMs": 1765900063500
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-launch-started-w7-a3",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001:started",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001",
    "resolution": "confirmed-applied",
    "appliedProof": {
      "kind": "launch-started",
      "workerRunId": "run-w7-a3-01",
      "startedAtMs": 1765900004000
    }
  }
}
```

### Step 5 (`m7`–`m8`): Local proposal-only worker execution (`OP-WORK-03`)

- **Isolation rule:** `leaseId` is retained inside the dispatcher and omitted from `conflict.resolve`. The worker produces a local patch artifact and returns `conflict.proposed` with token usage.

<!-- schema: worker.schema.json#/$defs/conflictResolveOrder -->
```json
{
  "kind": "conflict.resolve",
  "v": 1,
  "id": "ord-w7-a3",
  "payload": {
    "workId": "w7",
    "attempt": 3,
    "repo": "acme/app",
    "prNumber": 7,
    "branch": "jig/feat-7",
    "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "snapshot": {
      "mode": "file-ref",
      "snapshotDigest": "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      "evidenceRevision": 81,
      "snapshotRef": "snapshots/w7-r81.json"
    },
    "execution": {
      "workspaceRef": "worktrees/w7-a3",
      "procedure": "resolve-conflicts",
      "model": "claude-sonnet-4-6",
      "effort": "high",
      "deadlineAtMs": 1765900600000
    },
    "publicationMode": "proposal-only"
  }
}
```

<!-- schema: worker.schema.json#/$defs/conflictProposedReply -->
```json
{
  "kind": "conflict.proposed",
  "v": 1,
  "id": "prop-w7-a3",
  "replyTo": "ord-w7-a3",
  "payload": {
    "workId": "w7",
    "attempt": 3,
    "evidenceRevision": 81,
    "expectedHeadSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "patchDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
    "artifacts": [
      {
        "artifactId": "patch-w7-a3",
        "kind": "patch",
        "digest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
        "sizeBytes": 14820
      }
    ],
    "checksPassed": true,
    "usage": {
      "inputTokens": 42000,
      "outputTokens": 3100,
      "cachedInputTokens": 28000,
      "estimatedCostMicroUsd": 185000,
      "tokenBreakdown": [
        {
          "provider": "anthropic",
          "model": "claude-sonnet-4-6",
          "stage": "conflict.resolve",
          "inputTokens": 42000,
          "outputTokens": 3100,
          "cacheReadTokens": 28000,
          "cacheWriteTokens": 4000,
          "startedAtMs": 1765900004500,
          "endedAtMs": 1765900052700,
          "sourceEventId": "ev-tok-w7-a3-1"
        }
      ]
    },
    "summary": "Rebased jig/feat-7 onto bbbb... and verified local unit tests."
  }
}
```

### Step 6 (`m9`–`m10`): Durable proposal recording and parallel `git.push` reservation (`OP-HOST-07`, `OP-EFF-01`)

- **Ordering rule:** `work.result` (`resultKind: "proposal"`) and `effect.reserve` (`effectKind: "git.push"`) may run in parallel, but `effect.consume` (`OP-EFF-02`) fails with `409 proposal-mismatch` unless the proposal matching `(attempt, patchDigest)` is already durable.

<!-- schema: host.schema.json#/$defs/workResultRequest -->
```json
{
  "kind": "work.result",
  "v": 1,
  "id": "res-prop-w7-a3",
  "payload": {
    "idempotencyKey": "result:w7:3:proposal",
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "resultKind": "proposal",
    "outcome": "proposed",
    "evidenceRevision": 81,
    "patchDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
    "artifactDigests": [
      {
        "artifactId": "patch-w7-a3",
        "kind": "patch",
        "digest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
        "sizeBytes": 14820
      }
    ],
    "executionMeta": {
      "procedure": "resolve-conflicts",
      "model": "claude-sonnet-4-6",
      "effort": "high",
      "exitCode": 0,
      "durationMs": 48200,
      "appliedContextBundles": [
        {
          "bundleId": "org-rules-core",
          "repoId": "acme/agent-scaffolding",
          "commitSha": "1111111111111111111111111111111111111111",
          "digest": "sha256:9999999999999999999999999999999999999999999999999999999999999999"
        }
      ]
    },
    "usage": {
      "inputTokens": 42000,
      "outputTokens": 3100,
      "cachedInputTokens": 28000,
      "estimatedCostMicroUsd": 185000,
      "tokenBreakdown": [
        {
          "provider": "anthropic",
          "model": "claude-sonnet-4-6",
          "stage": "conflict.resolve",
          "inputTokens": 42000,
          "outputTokens": 3100,
          "cacheReadTokens": 28000,
          "cacheWriteTokens": 4000,
          "startedAtMs": 1765900004500,
          "endedAtMs": 1765900052700,
          "sourceEventId": "ev-tok-w7-a3-1"
        }
      ]
    },
    "actorAttribution": {
      "sourceSystem": "hub",
      "externalActorId": "host:h1",
      "principalId": "usr-alice"
    },
    "learningSignals": [
      {
        "signalId": "sig-w7-a3-01",
        "category": "procedure",
        "targetRef": "procedure:resolve-conflicts",
        "summaryDigest": "sha256:8888888888888888888888888888888888888888888888888888888888888888"
      }
    ],
    "summary": "Prepared rebased patch for jig/feat-7.",
    "completedAtMs": 1765900053000
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReserveRequest -->
```json
{
  "kind": "effect.reserve",
  "v": 1,
  "id": "res-push-w7-a3",
  "payload": {
    "idempotencyKey": "reserve:w7:3:git-push:4444",
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "grantRevision": 4,
    "expectedEvidenceRevision": 81,
    "effectKind": "git.push",
    "effectDigest": "sha256:5555555555555555555555555555555555555555555555555555555555555555",
    "target": {
      "repo": "acme/app",
      "branch": "jig/feat-7",
      "expectedHeadSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "patchDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444"
    }
  }
}
```

### Branch A (Normal publication success): `effect.consume` → `git push` → `confirmed-applied` → terminal close

1. Hub admits `effect.consume` for `reservationId: "2a2a...0002"`, transitioning the push effect to `possibly-sent`.
2. Host runs `git push --force-with-lease=refs/heads/jig/feat-7:aaaa...`, observes new head SHA `cccc...`, and immediately sends `effect.reconcile` (`confirmed-applied`) to release exclusivity.
3. Host sends `work.result` (`resultKind: "terminal"`, `outcome: "completed"`) and `lease.release`.

<!-- schema: effects.schema.json#/$defs/effectConsumeRequest -->
```json
{
  "kind": "effect.consume",
  "v": 1,
  "id": "con-push-w7-a3",
  "payload": {
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "grantRevision": 4,
    "expectedEvidenceRevision": 81,
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0002",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0002",
    "patchDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444"
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-push-ok-w7-a3",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0002:applied",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0002",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0002",
    "resolution": "confirmed-applied",
    "appliedProof": {
      "kind": "git-push-applied",
      "observedCommitSha": "cccccccccccccccccccccccccccccccccccccccc",
      "observedAtMs": 1765900056000
    }
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconciledReply -->
```json
{
  "kind": "effect.reconciled",
  "v": 1,
  "id": "rec-push-ok-reply",
  "replyTo": "rec-push-ok-w7-a3",
  "payload": {
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0002",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0002",
    "state": "confirmed-applied",
    "exclusivityReleased": true,
    "recordedAtMs": 1765900056100
  }
}
```

### Branch B (`m11` concurrent human push): `effect.consume` refused → terminal `superseded` + `lease.release`

Before `con-push-w7-a3` commits, a human pushes `dddd...` to `jig/feat-7`, advancing `evidenceRevision` monotonically from `81` to `82`. The hub refuses `effect.consume` with HTTP `409` (`effect.refused`); the host never runs `git push`, sends terminal `work.result` (`outcome: "superseded"`), and releases `leaseId`.

<!-- schema: effects.schema.json#/$defs/effectRefusedReply -->
```json
{
  "kind": "effect.refused",
  "v": 1,
  "id": "ref-push-w7-a3",
  "replyTo": "con-push-w7-a3",
  "payload": {
    "workId": "w7",
    "attempt": 3,
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0002",
    "expectedEvidenceRevision": 81,
    "currentEvidenceRevision": 82,
    "code": "stale-revision",
    "currentHeadSha": "dddddddddddddddddddddddddddddddddddddddd"
  }
}
```

<!-- schema: host.schema.json#/$defs/leaseReleaseRequest -->
```json
{
  "kind": "lease.release",
  "v": 1,
  "id": "rel-w7-a3",
  "payload": {
    "idempotencyKey": "release:1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "workId": "w7",
    "attempt": 3,
    "reason": "superseded"
  }
}
```

---

## Trace 2: Lost reply after `launch` admission

**Scenario:** Host `h1` persists `(reservationId: "2a2a...0010", invocationId: "3b3b...0010")` in its local write-ahead journal and sends `effect.consume` (`effectKind: "launch"`). The hub commits `possibly-started` and sends `effect.admitted`, but the network drops the reply.

### Step 1: Host queries `effect.status` (`OP-EFF-03`)

- **Rule:** The host must not retry `effect.consume` and must not spawn the worker.

<!-- schema: effects.schema.json#/$defs/effectStatusRequest -->
```json
{
  "kind": "effect.status",
  "v": 1,
  "id": "stat-launch-0010",
  "payload": {
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010"
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectStatusReply -->
```json
{
  "kind": "effect.status",
  "v": 1,
  "id": "stat-launch-0010-rep",
  "replyTo": "stat-launch-0010",
  "payload": {
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
    "workId": "w9",
    "attempt": 1,
    "effectKind": "launch",
    "state": "possibly-started",
    "exclusivityHeld": true,
    "admittedAtMs": 1765900100000,
    "evidenceDeadlineAtMs": 1765900160000,
    "serverTimeMs": 1765900105000
  }
}
```

### Path 2A (Same incarnation, never handed off): pre-handoff local-burn attestation (`OP-EFF-04`)

Because `h1` never transitioned `3b3b...0010` to `handoff-started`, its single-writer local journal atomically commits `burned-unused`, signs the `jig-burn-v1` attestation, and reconciles `confirmed-absent`.

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-launch-burn-0010",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010:burn",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
    "resolution": "confirmed-absent",
    "absenceEvidence": {
      "kind": "local-burn-attestation",
      "instanceId": "hub-prod-eu1",
      "hostId": "11111111111111111111111111111111",
      "incarnation": "inc-20261216-01",
      "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
      "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
      "burnedAtMs": 1765900106000,
      "signature": "c2lnbmVkX2J1cm5fYXR0ZXN0YXRpb25fdG9rZW5fMDE"
    }
  }
}
```

### Path 2B (Host crashed and restarted with intact signing key): `host.hello` fence → `host.held-state` → `runtime-fence`

1. After reboot, `h1` presents its new `X-Jig-Incarnation: inc-20261216-02` and passes `previousIncarnation: "inc-20261216-01"` in `host.hello`. Hub atomically fences `inc-20261216-01` (rejecting any late request from the old incarnation with `409 incarnation-fenced`).
2. `h1` calls `host.held-state` to discover `2a2a...0010`, verifies the local runtime process group has zero surviving worker processes (`observedProcesses: 0`), and sends `effect.reconcile` (`confirmed-absent` with `runtime-fence`).

<!-- schema: identity.schema.json#/$defs/hostHelloRequest -->
```json
{
  "kind": "host.hello",
  "v": 1,
  "id": "hello-h1-inc02",
  "payload": {
    "hostMode": "dispatcher",
    "packageDigest": "sha256:6666666666666666666666666666666666666666666666666666666666666666",
    "protocolVersions": [1],
    "capabilities": ["conflict.resolve", "review.respond", "ci.repair"],
    "ownerEligible": true,
    "previousIncarnation": "inc-20261216-01",
    "localHeldSummary": {
      "activeLeases": 0,
      "uncertainEffects": 1
    }
  }
}
```

<!-- schema: host.schema.json#/$defs/hostHeldStateReply -->
```json
{
  "kind": "host.held-state",
  "v": 1,
  "id": "held-h1-inc02-rep",
  "replyTo": "held-h1-inc02",
  "payload": {
    "hostId": "11111111111111111111111111111111",
    "activeIncarnation": "inc-20261216-02",
    "serverTimeMs": 1765900140000,
    "activeLeases": [],
    "pendingReservations": [],
    "uncertainEffects": [
      {
        "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
        "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
        "workId": "w9",
        "attempt": 1,
        "effectKind": "launch",
        "incarnation": "inc-20261216-01",
        "state": "possibly-started",
        "admittedAtMs": 1765900100000
      }
    ]
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-launch-fence-0010",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010:fence",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
    "resolution": "confirmed-absent",
    "absenceEvidence": {
      "kind": "runtime-fence",
      "previousIncarnation": "inc-20261216-01",
      "currentIncarnation": "inc-20261216-02",
      "observedProcesses": 0,
      "checkedAtMs": 1765900142000
    }
  }
}
```

---

## Trace 3: Push admission — post-handoff refusal vs crash escalation and Admin CLI resolution

**Scenario:** Host `h1` received `effect.admitted` for `git.push` (`reservationId: "2a2a...0020"`, `invocationId: "3b3b...0020"`) and durably transitioned its local journal to `handoff-started`.

### Path 3A (Authoritative synchronous rejection): `definite-refusal` (`OP-EFF-04`)

`git push --force-with-lease` fails synchronously because the remote head moved to `eeee...`. Because retries are disabled and the rejection is authoritative, `h1` sends `effect.reconcile` (`definite-refusal`), cleanly releasing exclusivity.

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-push-refused-0020",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020:refused",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0020",
    "resolution": "definite-refusal",
    "refusalProof": {
      "kind": "git-lease-rejected",
      "observedHeadSha": "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      "refusedAtMs": 1765900202000,
      "reason": "remote ref refs/heads/jig/feat-12 moved before force-with-lease push"
    }
  }
}
```

### Path 3B (Crash after handoff): `effect.escalate` (`OP-EFF-09`) → Admin CLI `operator-resolved`

Host `h1` crashes *after* starting `git push` and before receiving the remote reply. On restart, a point-in-time read of the forge or a new host incarnation is **not** sufficient to prove the push cannot still land. `h1` calls `effect.escalate`, keeping exclusivity held and creating an Inbox alert. After a human inspects the forge, an operator resolves it exclusively via the Server Admin CLI (never `/v1/*`).

<!-- schema: effects.schema.json#/$defs/effectEscalateRequest -->
```json
{
  "kind": "effect.escalate",
  "v": 1,
  "id": "esc-push-0020",
  "payload": {
    "idempotencyKey": "escalate:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0020",
    "reason": "crash-after-handoff",
    "observedStateSummary": "Host crashed after git push handoff; cannot prove remote push did not land.",
    "escalatedAtMs": 1765900250000
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectEscalateReply -->
```json
{
  "kind": "effect.escalated",
  "v": 1,
  "id": "esc-push-0020-rep",
  "replyTo": "esc-push-0020",
  "payload": {
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0020",
    "inboxItemId": "inb-esc-0020",
    "exclusivityHeld": true,
    "recordedAtMs": 1765900250100
  }
}
```

<!-- schema: effects.schema.json#/$defs/adminEffectResolveCommand -->
```json
{
  "kind": "admin.effect.resolve",
  "v": 1,
  "id": "adm-res-0020",
  "payload": {
    "idempotencyKey": "admin-resolve:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0020",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0020",
    "resolution": "operator-resolved",
    "operatorId": "admin-alice",
    "decision": "absent",
    "externalCheckSummary": "Verified GitHub reflog and audit log show no push to jig/feat-12 after 1765900190000.",
    "reason": "Confirmed push never reached origin; safe to release branch lock.",
    "resolvedAtMs": 1765900400000
  }
}
```

---

## Trace 4: Viewer `scopeDigest`, split batch, `Checking` invalidation and coarse reset

**Scenario:** A browser viewer connects (`viewer.hello`), receives a two-part split batch (`cursor: null` on part 1 so the cursor only advances on the final part) where a base move flips `w7` to `checking: true` (clearing `mergeCommand`), and later loses access to a large scope and receives a coarse `scopeInvalidation` (`reset: true`, `reason: "grant-narrowed"`).

### Step 1: Viewer handshake with closed `capabilities[]` and `scopeDigest` (`OP-VIEW-01`)

<!-- schema: viewer.schema.json#/$defs/viewerHelloReply -->
```json
{
  "kind": "viewer.hello",
  "v": 1,
  "id": "vh-rep-01",
  "replyTo": "vh-req-01",
  "payload": {
    "instanceId": "hub-prod-eu1",
    "principalId": "usr-bob",
    "grantRevision": 11,
    "grantExpiresAtMs": 1765910000000,
    "scopeDigest": "sha256:7777777777777777777777777777777777777777777777777777777777777777",
    "capabilities": ["work.read", "health.read", "work.operate"],
    "serverTimeMs": 1765900500000,
    "csrfToken": "Y3NyZl90b2tlbl9ib2JfMjAyNjEyMTY"
  }
}
```

### Step 2: Split batch part 1 (`cursor: null`) and part 2 (final commit cursor) with `Checking` invalidation (`OP-VIEW-03`)

- **Client rule:** Because `cursor` is `null` in part 1, the viewer buffers or applies the part without persisting a new cursor until part 2 arrives with the committed cursor. Offline readiness expiry compares against `serverTimeMs` + monotonic elapsed duration.

<!-- schema: viewer.schema.json#/$defs/viewerBatchReply -->
```json
{
  "kind": "viewer.batch",
  "v": 1,
  "id": "vb-part1",
  "replyTo": "vc-req-10",
  "payload": {
    "cursor": null,
    "batchId": "4c4c4c4c4c4c4c4c4c4c4c4c4c4c0001",
    "batchPart": 1,
    "batchTotal": 2,
    "streamSeq": 1401,
    "grantRevision": 11,
    "grantExpiresAtMs": 1765910000000,
    "scopeDigest": "sha256:7777777777777777777777777777777777777777777777777777777777777777",
    "serverTimeMs": 1765900510000,
    "updates": [
      {
        "workId": "w7",
        "repoId": "acme/app",
        "hostId": "11111111111111111111111111111111",
        "state": "checking",
        "evidenceRevision": 83,
        "updatedAtMs": 1765900509500,
        "reason": "default branch moved; re-verifying merge readiness",
        "checking": true,
        "readinessExpiresAtMs": null,
        "mergeCommand": null
      }
    ],
    "removals": []
  }
}
```

### Step 3: Grant narrowing delivers coarse `scopeInvalidation` (`reset: true`)

- **Client rule:** On `reset: true`, the viewer immediately clears all cached rows matching `removedRepositories` (or clears the entire cache when `reset: true`), discards its old cursor, and reloads via `viewer.snapshot` under the new `(grantRevision: 12, scopeDigest)`.

<!-- schema: viewer.schema.json#/$defs/viewerBatchReply -->
```json
{
  "kind": "viewer.batch",
  "v": 1,
  "id": "vb-reset-12",
  "replyTo": "vc-req-11",
  "payload": {
    "cursor": null,
    "streamSeq": 1405,
    "grantRevision": 12,
    "grantExpiresAtMs": 1765910000000,
    "scopeDigest": "sha256:8888888888888888888888888888888888888888888888888888888888888888",
    "serverTimeMs": 1765900520000,
    "updates": [],
    "removals": [],
    "scopeInvalidation": {
      "reason": "grant-narrowed",
      "reset": true,
      "removedRepositories": ["acme/secret-repo"]
    }
  }
}
```

---

## Trace 5: Hub restore quarantine and signed post-revocation `host.leave`

**Scenario:** The hub restores from backup, advances `recoveryEpoch` from `2` to `3`, and enters its mandatory 6-minute quarantine. Host `h1` discovers the new epoch via `POST /v1/epoch`, persists `highestVerifiedRecoveryEpoch = 3` (refusing any future regression to `2`), re-handshakes during quarantine, and later leaves cleanly with an idempotent signed retry.

### Step 1: Unauthenticated hub-signed epoch discovery (`OP-ID-01`)

<!-- schema: identity.schema.json#/$defs/epochFetchRequest -->
```json
{
  "kind": "epoch.fetch",
  "v": 1,
  "id": "ep-req-01",
  "payload": {
    "challenge": "Y2hhbGxlbmdlX2Vwb2NoXzIwMjYxMjE2X3Yx"
  }
}
```

<!-- schema: identity.schema.json#/$defs/epochCurrentReply -->
```json
{
  "kind": "epoch.current",
  "v": 1,
  "id": "ep-rep-01",
  "replyTo": "ep-req-01",
  "payload": {
    "instanceId": "hub-prod-eu1",
    "recoveryEpoch": 3,
    "quarantineActive": true,
    "quarantineEndsAtMs": 1765901360000,
    "issuedAtMs": 1765901000000,
    "challenge": "Y2hhbGxlbmdlX2Vwb2NoXzIwMjYxMjE2X3Yx",
    "retryMs": 15000
  }
}
```

### Step 2: Claim rejected during quarantine with signed `retryMs` (`OP-HOST-04`)

- **Rule:** During quarantine, `host.hello`, `host.status`, `host.held-state`, `effect.reconcile` and `effect.escalate` are permitted, while new claims and new admissions fail closed with `503 quarantine-active`.

<!-- schema: common.schema.json#/$defs/errorEnvelope -->
```json
{
  "kind": "error",
  "v": 1,
  "id": "err-quar-01",
  "replyTo": "claim-during-quar",
  "payload": {
    "code": "quarantine-active",
    "reason": "hub recovery quarantine is active until 1765901360000; new claims are blocked",
    "retryMs": 15000,
    "traceId": "tr-quar-001",
    "details": {
      "recoveryEpoch": 3,
      "quarantineEndsAtMs": 1765901360000
    }
  }
}
```

### Step 3: Signed `POST /v1/leave` retry after revocation (`OP-ID-07`)

If the first `host.leave` commits revocation and its reply is lost, a retry signed with the same key under the current `recoveryEpoch` (`3`) returns `200 host.left` (`alreadyRevoked: true`) within the 24-hour idempotent-leave window; any other `/v1/*` route returns `401 credential-revoked`.

<!-- schema: identity.schema.json#/$defs/hostLeaveRequest -->
```json
{
  "kind": "host.leave",
  "v": 1,
  "id": "leave-h1-01",
  "payload": {
    "idempotencyKey": "leave:11111111111111111111111111111111:01",
    "reason": "operator-leave"
  }
}
```

<!-- schema: identity.schema.json#/$defs/hostLeftReply -->
```json
{
  "kind": "host.left",
  "v": 1,
  "id": "leave-h1-01-rep",
  "replyTo": "leave-h1-01",
  "payload": {
    "hostId": "11111111111111111111111111111111",
    "revokedAtMs": 1765902000000,
    "alreadyRevoked": true,
    "releasedLeaseCount": 0
  }
}
```
