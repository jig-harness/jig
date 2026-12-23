# Hosted Hub Protocol — Annotated Transition Traces

This document walks through seven end-to-end protocol traces. Every trace states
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
          "target": {
            "targetKind": "pr-branch",
            "prNumber": 7,
            "branch": "jig/feat-7",
            "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
          },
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
    "target": {
      "targetKind": "pr-branch",
      "prNumber": 7,
      "branch": "jig/feat-7",
      "headSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    },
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
      "workspaceDigest": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      "bindingAuthorityGeneration": 7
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
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001",
    "journalTipSeq": 40,
    "journalTipDigest": "sha256:1010101010101010101010101010101010101010101010101010101010101010"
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
    "authorityGeneration": 7,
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
      "outputDir": "artifacts/w7-a3",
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
        "relativePath": "rebased.patch",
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

### Step 5b (`m8b`): Launch exit settlement (`launch-exited`) before publication (`OP-EFF-04`)

- **Settlement rule:** Once the worker subprocess exits cleanly (`exitCode: 0`) and its OS process group holds zero live processes, the dispatcher settles the `launch` effect (`running -> settled`) via `effect.reconcile` (`launch-exited`). This releases launch exclusivity while keeping attempt `3` open for `git.push`.

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-launch-exited-w7-a3",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001:exited",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001",
    "resolution": "confirmed-applied",
    "appliedProof": {
      "kind": "launch-exited",
      "workerRunId": "run-w7-a3-01",
      "exitCode": 0,
      "zeroLiveProcesses": true,
      "exitedAtMs": 1765900052800
    }
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconciledReply -->
```json
{
  "kind": "effect.reconciled",
  "v": 1,
  "id": "rec-launch-exited-reply",
  "replyTo": "rec-launch-exited-w7-a3",
  "payload": {
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0001",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0001",
    "state": "settled",
    "exclusivityReleased": true,
    "recordedAtMs": 1765900052900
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
      "expectedNewHeadSha": "cccccccccccccccccccccccccccccccccccccccc",
      "patchDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
      "bindingAuthorityGeneration": 7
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
    "journalTipSeq": 41,
    "journalTipDigest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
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

### Branch B (`m11` concurrent human push): `effect.consume` refused → terminal `aborted` + `lease.release`

Before `con-push-w7-a3` commits, a human pushes `dddd...` to `jig/feat-7`, advancing `evidenceRevision` monotonically from `81` to `82`. The hub refuses `effect.consume` with HTTP `409` (`effect.refused`); the host never runs `git push`, sends terminal `work.result` (`resultKind: "terminal"`, `outcome: "aborted"`), and releases `leaseId` with `reason: "superseded"`.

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

<!-- schema: host.schema.json#/$defs/workResultRequest -->
```json
{
  "kind": "work.result",
  "v": 1,
  "id": "res-term-aborted-w7-a3",
  "payload": {
    "idempotencyKey": "result:w7:3:terminal-aborted",
    "workId": "w7",
    "attempt": 3,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0001",
    "resultKind": "terminal",
    "outcome": "aborted",
    "evidenceRevision": 82,
    "completedAtMs": 1765900056500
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
      "baseAnchorSeq": 41,
      "baseAnchorDigest": "sha256:1212121212121212121212121212121212121212121212121212121212121212",
      "anchoredTipSeq": 41,
      "anchoredTipDigest": "sha256:1212121212121212121212121212121212121212121212121212121212121212",
      "journalSeq": 42,
      "journalPrevDigest": "sha256:1212121212121212121212121212121212121212121212121212121212121212",
      "checkpointKind": "hub-highwater",
      "checkpointSeq": 42,
      "checkpointTipDigest": "sha256:e7117be063337f1c4aefc9fe6991372587b8a34b1b4e2281675b19ab7aca7464",
      "chainProof": [
        {
          "seq": 42,
          "prevDigest": "sha256:1212121212121212121212121212121212121212121212121212121212121212",
          "entryKind": "burned-unused",
          "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
          "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
          "recordedAtMs": 1765900106000,
          "entryDigest": "sha256:e7117be063337f1c4aefc9fe6991372587b8a34b1b4e2281675b19ab7aca7464"
        }
      ],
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
    "complete": true,
    "page": {
      "limit": 200,
      "nextCursor": null,
      "hasMore": false,
      "watermarkRevision": 140,
      "totalEstimate": 1
    },
    "activeLeases": [],
    "ownerLeases": [],
    "pendingReservations": [],
    "uncertainEffects": [
      {
        "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0010",
        "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0010",
        "workId": "w9",
        "attempt": 1,
        "effectKind": "launch",
        "target": {
          "workflow": "conflict.resolve",
          "model": "claude-sonnet-4-6",
          "workspaceDigest": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
          "bindingAuthorityGeneration": 7
        },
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
      "workerRunId": "run-w9-a1-01",
      "runtimeHandleId": "cgroup:jig-w9-a1-3b3b0010",
      "fenceKind": "cgroup-exited",
      "observedProcesses": 0,
      "terminalExitObservedAtMs": 1765900141500,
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

Host `h1` crashes *after* starting `git push` and before receiving the remote reply. On restart, a point-in-time read of the forge or a new host incarnation is **not** sufficient to prove the push cannot still land—nor is token revocation combined with a point-in-time ref/reflog read alone, because a request accepted by the forge before revocation can still commit afterward. An operator must also **never** delete the target ref before proving whether the original push already landed, because deleting the ref destroys evidence of an already-applied push. `h1` calls `effect.escalate`, keeping exclusivity held and creating an Inbox alert. Only after an operator establishes both **sender exclusion** (host rebooted/fenced and installation token revoked so no new request can depart) and **authoritative invocation outcome plus destination exclusion** (freezing `refs/heads/jig/feat-12` under a branch-update lock/ruleset so no already-accepted in-flight update can commit, and then confirming from the forge's authoritative receive-pack/audit log that invocation `3b3b...0020` never landed and the ref remained at `expectedHeadSha`) may the Server Admin CLI resolve the effect as `absent`; whenever authoritative outcome or destination exclusion is inconclusive, exclusivity stays held.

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
    "senderExclusionProof": "Host h1 rebooted to inc-20261216-02 and installation token tok-4491 revoked at 1765900350000.",
    "destinationExclusionProof": "Target ref refs/heads/jig/feat-12 frozen under branch-update ruleset rs-901 at 1765900380000 blocking all pushes; forge ref state remained at expectedHeadSha past the destination request timeout window and org push audit log confirmed zero commits for expectedNewHeadSha.",
    "externalCheckSummary": "Verified sender token revocation, destination branch-update freeze fence, expired request window, and forge ref/audit state confirming invocation 3b3b...0020 never landed.",
    "reason": "Both sender exclusion and authoritative absence plus destination freeze fence established; safe to release branch lock.",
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
  "meta": {
    "serverTimeMs": 1765900500000,
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
    "spanId": "00f067aa0ba902b7",
    "requestId": "vh-req-01",
    "retryMs": null
  },
  "payload": {
    "instanceId": "hub-prod-eu1",
    "principalId": "usr-bob",
    "principalKind": "human",
    "fleetScope": "owned",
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

- **Client rule:** Because `cursor` is `null` in part 1, the viewer buffers or applies the part without persisting a new cursor until part 2 arrives with the committed cursor. Parts carry consecutive `streamSeq` values from part 1 (`OP-VIEW-03`). Offline readiness expiry compares against `serverTimeMs` + monotonic elapsed duration.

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
        "prNumber": 7,
        "title": "Fix rebase race in dispatch queue",
        "url": "https://github.com/acme/app/pull/7",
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

The viewer immediately requests part 2 using the `batchId` and `partIndex: 2`, and receives the committed cursor together with `inboxUpdates` and `healthDelta`:

<!-- schema: viewer.schema.json#/$defs/viewerChangesRequest -->
```json
{
  "kind": "viewer.changes",
  "v": 1,
  "id": "vc-req-10-p2",
  "payload": {
    "cursor": "cur_view_bob_g11_s1400",
    "waitMs": 0,
    "batchId": "4c4c4c4c4c4c4c4c4c4c4c4c4c4c0001",
    "partIndex": 2
  }
}
```

<!-- schema: viewer.schema.json#/$defs/viewerBatchReply -->
```json
{
  "kind": "viewer.batch",
  "v": 1,
  "id": "vb-part2",
  "replyTo": "vc-req-10-p2",
  "payload": {
    "cursor": "cur_view_bob_g11_s1402",
    "batchId": "4c4c4c4c4c4c4c4c4c4c4c4c4c4c0001",
    "batchPart": 2,
    "batchTotal": 2,
    "streamSeq": 1402,
    "grantRevision": 11,
    "grantExpiresAtMs": 1765910000000,
    "scopeDigest": "sha256:7777777777777777777777777777777777777777777777777777777777777777",
    "serverTimeMs": 1765900510200,
    "updates": [],
    "removals": [],
    "inboxUpdates": [
      {
        "inboxId": "inb-w7-q1",
        "workId": "w7",
        "repoId": "acme/app",
        "occurrenceId": "occ-w7-01",
        "questionDigest": "sha256:abababababababababababababababababababababababababababababababab",
        "category": "needs-decision",
        "summary": "Confirm whether to keep retry timeout at 30s.",
        "createdAtMs": 1765900510100
      }
    ],
    "inboxRemovals": [],
    "healthDelta": {
      "quarantineActive": false,
      "activeHosts": 3,
      "degradedSources": [],
      "hubCircuitBreakers": { "complete": true, "holds": [] },
      "escalatedEffects": 0
    }
  }
}
```

### Step 3: Grant narrowing delivers top-level `reset: true` with `scopeInvalidation`

- **Client rule:** On top-level `reset: true`, the viewer immediately clears all cached rows matching `removedRepositories` (or clears the entire cache when `reset: true`), discards its old cursor, and reloads via `viewer.snapshot` under the new `(grantRevision: 12, scopeDigest)`.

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
    "reset": true,
    "updates": [],
    "removals": [],
    "scopeInvalidation": {
      "reason": "grant-narrowed",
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

- **Rule:** During quarantine, including a long recovery hold, `host.hello`, `host.status`, `host.held-state`, `effect.reconcile`, `effect.escalate`, source intake, `credential.refresh` and `host.leave` are permitted because they admit no work or effect, while new claims and new admissions fail closed with `503 quarantine-active`.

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

### Step 3: Signed `POST /v1/leave` retry after revocation (`OP-ID-08`)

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

---

## Trace 6: End-to-end pickup and `pr-open` publication

**Scenario:** Tracker item `JIG-410` (`workId: "w410"`, `repo: "acme/app"`) is offered to host `h1` with a typed `pickup` target. The dispatcher claims `w410`, launches a proposal-only pickup worker (`OP-WORK-02`), settles `launch-exited`, records the proposal, publishes the new branch via `git.push`, opens the pull request via `forge.write` (`action: "pr-open"`, no `prNumber` required), and confirms application with `forge-write-applied`.

### Step 1: Proposal-only `pickup.execute` order and `pickup.proposed` reply (`OP-WORK-02`)

<!-- schema: worker.schema.json#/$defs/pickupExecuteOrder -->
```json
{
  "kind": "pickup.execute",
  "v": 1,
  "id": "ord-pickup-w410",
  "payload": {
    "workId": "w410",
    "attempt": 1,
    "authorityGeneration": 7,
    "repo": "acme/app",
    "itemId": "JIG-410",
    "baseSha": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "snapshot": {
      "mode": "file-ref",
      "snapshotDigest": "sha256:3131313131313131313131313131313131313131313131313131313131313131",
      "evidenceRevision": 14,
      "snapshotRef": "snapshots/w410-r14.json"
    },
    "execution": {
      "workspaceRef": "worktrees/w410-a1",
      "outputDir": "artifacts/w410-a1",
      "procedure": "do-item",
      "model": "claude-sonnet-4-6",
      "effort": "high",
      "deadlineAtMs": 1765902600000
    },
    "publicationMode": "proposal-only"
  }
}
```

<!-- schema: worker.schema.json#/$defs/pickupProposedReply -->
```json
{
  "kind": "pickup.proposed",
  "v": 1,
  "id": "prop-pickup-w410",
  "replyTo": "ord-pickup-w410",
  "payload": {
    "workId": "w410",
    "attempt": 1,
    "evidenceRevision": 14,
    "proposedBranch": "jig/jig-410-cache-metrics",
    "patchDigest": "sha256:4141414141414141414141414141414141414141414141414141414141414141",
    "artifacts": [
      {
        "artifactId": "patch-w410-a1",
        "kind": "patch",
        "relativePath": "pickup.patch",
        "digest": "sha256:4141414141414141414141414141414141414141414141414141414141414141",
        "sizeBytes": 22410
      },
      {
        "artifactId": "pr-draft-w410-a1",
        "kind": "pr-draft",
        "relativePath": "pr-draft.json",
        "digest": "sha256:4242424242424242424242424242424242424242424242424242424242424242",
        "sizeBytes": 1480
      }
    ],
    "usage": {
      "inputTokens": 58000,
      "outputTokens": 4800,
      "cachedInputTokens": 36000,
      "estimatedCostMicroUsd": 240000,
      "tokenBreakdown": [
        {
          "provider": "anthropic",
          "model": "claude-sonnet-4-6",
          "stage": "pickup",
          "inputTokens": 58000,
          "outputTokens": 4800,
          "cacheReadTokens": 36000,
          "startedAtMs": 1765902010000,
          "endedAtMs": 1765902095000
        }
      ]
    },
    "summary": "Implemented per-model cache metric capture with unit tests."
  }
}
```

### Step 2: Trusted publisher reserves and settles `forge.write` (`action: "pr-open"`) (`OP-EFF-01`, `OP-EFF-04`)

After `launch-exited`, durable proposal recording, and settled `git.push` of `jig/jig-410-cache-metrics`, the host opens the pull request through the typed `forgePrOpenTarget` variant (which requires `baseBranch`, `headBranch`, `titleDigest`, `bodyDigest`, and `bindingAuthorityGeneration` without `prNumber`), then confirms the created pull request identifier via `forge-write-applied`.

<!-- schema: effects.schema.json#/$defs/effectReserveRequest -->
```json
{
  "kind": "effect.reserve",
  "v": 1,
  "id": "res-propen-w410",
  "payload": {
    "idempotencyKey": "reserve:w410:1:pr-open",
    "workId": "w410",
    "attempt": 1,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0410",
    "grantRevision": 4,
    "expectedEvidenceRevision": 14,
    "effectKind": "forge.write",
    "effectDigest": "sha256:4343434343434343434343434343434343434343434343434343434343434343",
    "target": {
      "action": "pr-open",
      "repo": "acme/app",
      "baseBranch": "main",
      "headBranch": "jig/jig-410-cache-metrics",
      "titleDigest": "sha256:4444444444444444444444444444444444444444444444444444444444444444",
      "bodyDigest": "sha256:4545454545454545454545454545454545454545454545454545454545454545",
      "bindingAuthorityGeneration": 7
    }
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-propen-w410",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0410:applied",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0410",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0410",
    "resolution": "confirmed-applied",
    "appliedProof": {
      "kind": "forge-write-applied",
      "forgeRecordId": "pr:acme/app/410",
      "pullRequest": {
        "repo": "acme/app",
        "baseBranch": "main",
        "headBranch": "jig/jig-410-cache-metrics",
        "headCommitSha": "4141414141414141414141414141414141414141"
      },
      "observedAtMs": 1765902110000
    }
  }
}
```

---

## Trace 7: End-to-end review round and thread-reply publication

**Scenario:** Reviewers post an inline comment on PR `p7` (`threadId: "thr-901"`, `threadRevision: 3`). Host `h1` launches a proposal-only review worker (`OP-WORK-04`) bound to `(threadId, threadRevision)`, receives a structured `review-reply` artifact, settles `launch-exited`, and publishes the thread reply via `forge.write` (`action: "reply-thread"`).

### Step 1: `review.respond` order and `review.proposed` reply (`OP-WORK-04`)

<!-- schema: worker.schema.json#/$defs/reviewRespondOrder -->
```json
{
  "kind": "review.respond",
  "v": 1,
  "id": "ord-rev-w7-a4",
  "payload": {
    "workId": "w7",
    "attempt": 4,
    "authorityGeneration": 7,
    "repo": "acme/app",
    "prNumber": 7,
    "headSha": "cccccccccccccccccccccccccccccccccccccccc",
    "threadsInSnapshot": false,
    "threads": [
      {
        "threadId": "thr-901",
        "threadRevision": 3
      }
    ],
    "snapshot": {
      "mode": "file-ref",
      "snapshotDigest": "sha256:5151515151515151515151515151515151515151515151515151515151515151",
      "evidenceRevision": 84,
      "snapshotRef": "snapshots/w7-r84.json"
    },
    "execution": {
      "workspaceRef": "worktrees/w7-a4",
      "outputDir": "artifacts/w7-a4",
      "procedure": "resolve-review-comments",
      "model": "claude-sonnet-4-6",
      "effort": "medium",
      "deadlineAtMs": 1765903600000
    },
    "publicationMode": "proposal-only"
  }
}
```

<!-- schema: worker.schema.json#/$defs/reviewProposedReply -->
```json
{
  "kind": "review.proposed",
  "v": 1,
  "id": "prop-rev-w7-a4",
  "replyTo": "ord-rev-w7-a4",
  "payload": {
    "workId": "w7",
    "attempt": 4,
    "evidenceRevision": 84,
    "threadOutcomes": [
      {
        "threadId": "thr-901",
        "threadRevision": 3,
        "disposition": "replied"
      }
    ],
    "artifacts": [
      {
        "artifactId": "reply-thr-901",
        "kind": "review-reply",
        "relativePath": "replies/review-replies.json",
        "digest": "sha256:5252525252525252525252525252525252525252525252525252525252525252",
        "sizeBytes": 420
      }
    ],
    "usage": {
      "inputTokens": 19000,
      "outputTokens": 920,
      "cachedInputTokens": 14000,
      "tokenBreakdown": [
        {
          "provider": "anthropic",
          "model": "claude-sonnet-4-6",
          "stage": "review.respond",
          "inputTokens": 19000,
          "outputTokens": 920,
          "cacheReadTokens": 14000,
          "startedAtMs": 1765903010000,
          "endedAtMs": 1765903028000
        }
      ]
    },
    "summary": "Explained retry-window guard on thread thr-901 without code change."
  }
}
```

### Step 2: Trusted publisher reserves and settles `forge.write` (`action: "reply-thread"`) (`OP-EFF-01`, `OP-EFF-04`)

<!-- schema: effects.schema.json#/$defs/effectReserveRequest -->
```json
{
  "kind": "effect.reserve",
  "v": 1,
  "id": "res-reply-thr-901",
  "payload": {
    "idempotencyKey": "reserve:w7:4:reply-thread:thr-901:r3",
    "workId": "w7",
    "attempt": 4,
    "leaseId": "1e1e1e1e1e1e1e1e1e1e1e1e1e1e0004",
    "grantRevision": 4,
    "expectedEvidenceRevision": 84,
    "effectKind": "forge.write",
    "effectDigest": "sha256:5353535353535353535353535353535353535353535353535353535353535353",
    "target": {
      "action": "reply-thread",
      "repo": "acme/app",
      "prNumber": 7,
      "bodyDigest": "sha256:5252525252525252525252525252525252525252525252525252525252525252",
      "bindingAuthorityGeneration": 7,
      "threadId": "thr-901",
      "threadRevision": 3
    }
  }
}
```

<!-- schema: effects.schema.json#/$defs/effectReconcileRequest -->
```json
{
  "kind": "effect.reconcile",
  "v": 1,
  "id": "rec-reply-thr-901",
  "payload": {
    "idempotencyKey": "reconcile:2a2a2a2a2a2a2a2a2a2a2a2a2a2a0901:applied",
    "reservationId": "2a2a2a2a2a2a2a2a2a2a2a2a2a2a0901",
    "invocationId": "3b3b3b3b3b3b3b3b3b3b3b3b3b3b0901",
    "resolution": "confirmed-applied",
    "appliedProof": {
      "kind": "forge-write-applied",
      "forgeRecordId": "comment:acme/app/7:99812",
      "observedAtMs": 1765903040000
    }
  }
}
```

---

## Trace 8: Host enrollment and credential redemption (`OP-ID-02`, `OP-ID-04`, `OP-ID-05`)

**Scenario:** A fresh shared dispatcher host generates a persistent Ed25519 signing key (`publicKey` / `keyFingerprint`) and an ephemeral X25519 encryption key (`encryptionPublicKey` / `encryptionKeyFingerprint`), calls `join.start` (`OP-ID-02`), receives a separate secret `pollToken` and `userCode`, polls `join.status` (`OP-ID-04`) until an operator approves both key fingerprints via `OP-ID-03`, and redeems the single-use `joinGrantToken` with a host Ed25519 `hostProofSignature` over `redeemChallenge` (`OP-ID-05`) to obtain its X25519-sealed credential (`sealedCredential`). Both `join.start` and `join.redeem` are `at-most-once-no-retry`: if the `join.redeem` reply is lost, the operator revokes the stale enrollment (`OP-ID-09`) and the host starts a fresh join.

### Step 1: Host calls `join.start` (`OP-ID-02`) and receives `join.started`

<!-- schema: identity.schema.json#/$defs/joinStartRequest -->
```json
{
  "kind": "join.start",
  "v": 1,
  "id": "join-start-h2",
  "payload": {
    "publicKey": "aG9zdF9lZDI1NTE5X3B1YmxpY19rZXlfZWFfMDI",
    "keyFingerprint": "sha256:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
    "encryptionPublicKey": "aG9zdF94MjU1MTlfZXBoZW1lcmFsX2tleV8wMg",
    "encryptionKeyFingerprint": "sha256:b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
    "role": "dispatcher",
    "hostMode": "dispatcher",
    "hostKind": "shared",
    "totalSlots": 8,
    "label": "shared-runner-eu2",
    "requestedScope": {
      "repositories": ["acme/app"],
      "queues": ["engineering"],
      "integrationNamespaces": []
    },
    "challenge": "Y2hhbGxlbmdlX2pvaW5fc3RhcnRfMDI"
  }
}
```

<!-- schema: identity.schema.json#/$defs/joinStartedReply -->
```json
{
  "kind": "join.started",
  "v": 1,
  "id": "join-start-h2-rep",
  "replyTo": "join-start-h2",
  "payload": {
    "joinId": "9a9a9a9a9a9a9a9a9a9a9a9a9a9a0002",
    "pollToken": "c2VjcmV0X3BvbGxfdG9rZW5faDJfMDI",
    "userCode": "JIG4-K8M2",
    "verificationUri": "https://hub.example.internal/enroll",
    "pollIntervalMs": 3000,
    "expiresAtMs": 1765904600000,
    "challenge": "Y2hhbGxlbmdlX2pvaW5fc3RhcnRfMDI"
  }
}
```

### Step 2: Host polls `join.status` (`OP-ID-04`) after administrator approval (`OP-ID-03`)

<!-- schema: identity.schema.json#/$defs/joinStatusRequest -->
```json
{
  "kind": "join.status",
  "v": 1,
  "id": "join-status-h2-02",
  "payload": {
    "joinId": "9a9a9a9a9a9a9a9a9a9a9a9a9a9a0002",
    "pollToken": "c2VjcmV0X3BvbGxfdG9rZW5faDJfMDI",
    "challenge": "Y2hhbGxlbmdlX2pvaW5fc3RhdHVzXzAy"
  }
}
```

<!-- schema: identity.schema.json#/$defs/joinStatusReply -->
```json
{
  "kind": "join.status",
  "v": 1,
  "id": "join-status-h2-02-rep",
  "replyTo": "join-status-h2-02",
  "payload": {
    "joinId": "9a9a9a9a9a9a9a9a9a9a9a9a9a9a0002",
    "status": "approved",
    "challenge": "Y2hhbGxlbmdlX2pvaW5fc3RhdHVzXzAy",
    "joinGrantToken": "signed-grant-v1_h2_9a9a0002_hub-ed25519-sig",
    "redeemChallenge": "cmVkZWVtX2NoYWxsZW5nZV9oMl8wMg"
  }
}
```

### Step 3: Host redeems `join.redeem` (`OP-ID-05`) and receives `sealedCredential`

<!-- schema: identity.schema.json#/$defs/joinRedeemRequest -->
```json
{
  "kind": "join.redeem",
  "v": 1,
  "id": "join-redeem-h2",
  "payload": {
    "joinGrantToken": "signed-grant-v1_h2_9a9a0002_hub-ed25519-sig",
    "redeemChallenge": "cmVkZWVtX2NoYWxsZW5nZV9oMl8wMg",
    "initialIncarnation": "inc-20261216-h2-01",
    "hostKeyFingerprint": "sha256:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
    "encryptionKeyFingerprint": "sha256:b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
    "hubKeyFingerprint": "sha256:c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3",
    "hostProofSignature": "aG9zdF9lZDI1NTE5X3JlZGVlbV9wcm9vZl9oMl8wMg"
  }
}
```

<!-- schema: identity.schema.json#/$defs/joinRedeemedReply -->
```json
{
  "kind": "join.redeemed",
  "v": 1,
  "id": "join-redeem-h2-rep",
  "replyTo": "join-redeem-h2",
  "payload": {
    "instanceId": "hub-prod-eu1",
    "hostId": "22222222222222222222222222222222",
    "activeIncarnation": "inc-20261216-h2-01",
    "credentialId": "cred-h2-01",
    "sealedCredential": "eDI1NTE5X3NlYWxlZF9jcmVkZW50aWFsX2gyXzAx",
    "grantRevision": 1,
    "grantExpiresAtMs": 1773676600000,
    "scope": {
      "repositories": ["acme/app"],
      "queues": ["engineering"],
      "integrationNamespaces": []
    }
  }
}
```
