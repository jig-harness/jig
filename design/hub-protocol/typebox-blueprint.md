# Portable TypeBox blueprint for `packages/protocol`

This design-only blueprint defines the exact portable
[TypeBox](../../GLOSSARY.md#typebox) declarations intended for the internal
`packages/protocol` workspace package at implementation time
([ADR-0020](../../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)
v1.1). It adds no dependency to `package.json` and contains no server code,
storage imports, policy or secrets. Every schema below is mirrored 1-to-1 by
the Draft 2020-12 JSON Schemas in `schemas/*.schema.json` and verified against
`fixtures/accepted/` and `fixtures/rejected/`.

## Common primitives, envelope, headers and errors

```ts
import { Type, type Static, type TSchema } from "@sinclair/typebox";

/** Portable bounds and patterns (no runtime-only imports). */
export const MAX_SAFE_INT = 9_007_199_254_740_991;
export const IdToken = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9._-]+$",
});
export const SubjectId = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9._:-]+$",
});
export const Hex128 = Type.String({
  minLength: 32,
  maxLength: 32,
  pattern: "^[a-f0-9]{32}$",
});
export const GitSha40 = Type.String({
  minLength: 40,
  maxLength: 40,
  pattern: "^[a-f0-9]{40}$",
});
export const Sha256Digest = Type.String({
  minLength: 71,
  maxLength: 71,
  pattern: "^sha256:[a-f0-9]{64}$",
});
export const Base64UrlToken = Type.String({
  minLength: 16,
  maxLength: 512,
  pattern: "^[A-Za-z0-9_-]+$",
});
export const CursorToken = Type.String({
  minLength: 1,
  maxLength: 4096,
  pattern: "^[A-Za-z0-9_-]+$",
});
export const RepoSlug = Type.String({
  minLength: 3,
  maxLength: 200,
  pattern: "^[a-z0-9._-]+/[a-z0-9._-]+$",
});
export const EpochMs = Type.Integer({ minimum: 0, maximum: MAX_SAFE_INT });
export const DurationMs = Type.Integer({ minimum: 0, maximum: 86_400_000 });
export const PosSeq = Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT });
export const NonNegSeq = Type.Integer({ minimum: 0, maximum: MAX_SAFE_INT });

/** Layer 1: RFC 9421 transport/auth header context (validated outside JSON body). */
export const Rfc9421HeaderContext = Type.Object(
  {
    instanceId: IdToken,
    credentialId: IdToken,
    incarnation: IdToken,
    authorityGeneration: PosSeq,
    recoveryEpoch: NonNegSeq,
    createdSec: Type.Integer({ minimum: 0, maximum: MAX_SAFE_INT }),
    expiresSec: Type.Integer({ minimum: 1, maximum: MAX_SAFE_INT }),
    nonce: Base64UrlToken,
    contentDigest: Type.String({
      minLength: 53,
      maxLength: 64,
      pattern: "^sha-256=:[A-Za-z0-9+/=]{43,44}:$",
    }),
  },
  { additionalProperties: false },
);

/** Layer 2: Common closed JSON envelope. */
export const Envelope = <K extends string, P extends TSchema>(
  kind: K,
  v: number,
  payload: P,
  options?: { readonly isReply?: boolean },
) =>
  Type.Object(
    {
      kind: Type.Literal(kind),
      v: Type.Literal(v),
      id: IdToken,
      ...(options?.isReply ? { replyTo: IdToken } : {}),
      payload,
    },
    { additionalProperties: false },
  );

export const ErrorCode = Type.Union([
  Type.Literal("invalid-request"),
  Type.Literal("digest-mismatch"),
  Type.Literal("invalid-cursor"),
  Type.Literal("unauthorized"),
  Type.Literal("signature-invalid"),
  Type.Literal("signature-expired"),
  Type.Literal("nonce-reused"),
  Type.Literal("credential-revoked"),
  Type.Literal("credential-suspended"),
  Type.Literal("csrf-failed"),
  Type.Literal("instance-mismatch"),
  Type.Literal("outside-scope"),
  Type.Literal("grant-stale"),
  Type.Literal("owner-ineligible"),
  Type.Literal("authority-unverified"),
  Type.Literal("effect-forbidden"),
  Type.Literal("not-found"),
  Type.Literal("method-not-allowed"),
  Type.Literal("stale-revision"),
  Type.Literal("stale-generation"),
  Type.Literal("stale-recovery-epoch"),
  Type.Literal("key-reused"),
  Type.Literal("offer-expired"),
  Type.Literal("lease-lost"),
  Type.Literal("exclusivity-held"),
  Type.Literal("already-consumed"),
  Type.Literal("reconciliation-proof-invalid"),
  Type.Literal("host-conflict"),
  Type.Literal("work-stopped"),
  Type.Literal("budget-exhausted"),
  Type.Literal("cursor-expired"),
  Type.Literal("payload-too-large"),
  Type.Literal("version-incompatible"),
  Type.Literal("rate-limited"),
  Type.Literal("internal-defect"),
  Type.Literal("quarantine-active"),
  Type.Literal("recovery-paused"),
  Type.Literal("hub-busy"),
  Type.Literal("dependency-unavailable"),
  Type.Literal("deadline-passed"),
]);

export const ErrorEnvelope = Type.Object(
  {
    kind: Type.Literal("error"),
    v: Type.Literal(1),
    id: IdToken,
    replyTo: Type.Optional(IdToken),
    payload: Type.Object(
      {
        code: ErrorCode,
        reason: Type.String({ minLength: 1, maxLength: 512 }),
        retryMs: Type.Optional(DurationMs),
        traceId: Type.Optional(IdToken),
        details: Type.Optional(
          Type.Record(
            Type.String({ pattern: "^[a-z][A-Za-z0-9]{0,63}$" }),
            Type.Union([Type.String({ maxLength: 256 }), Type.Integer(), Type.Boolean(), Type.Null()]),
          ),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const HostScope = Type.Object(
  {
    repositories: Type.Array(RepoSlug, { maxItems: 500 }),
    queues: Type.Array(SubjectId, { maxItems: 500 }),
    integrationNamespaces: Type.Optional(Type.Array(SubjectId, { maxItems: 100 })),
  },
  { additionalProperties: false },
);

export type ErrorCodeType = Static<typeof ErrorCode>;
```

## Boundary 1: Identity and management

```ts
export const EpochFetchRequest = Envelope(
  "epoch.fetch",
  1,
  Type.Object(
    {
      expectedInstanceId: IdToken,
      challenge: Type.String({ minLength: 22, maxLength: 64, pattern: "^[A-Za-z0-9_-]+$" }),
    },
    { additionalProperties: false },
  ),
);

export const EpochFetchReply = Envelope(
  "epoch.current",
  1,
  Type.Object(
    {
      instanceId: IdToken,
      recoveryEpoch: NonNegSeq,
      authorityGeneration: PosSeq,
      quarantineUntilAtMs: Type.Union([EpochMs, Type.Null()]),
      serverAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);

export const HostHelloRequest = Envelope(
  "host.hello",
  1,
  Type.Object(
    {
      role: Type.Union([Type.Literal("dispatcher"), Type.Literal("integration")]),
      packageManifestDigest: Sha256Digest,
      harnessDigest: Type.Optional(Sha256Digest),
      pluginDigest: Type.Optional(Sha256Digest),
      protocolVersions: Type.Record(
        Type.String({ pattern: "^[a-z][a-z0-9.-]{1,63}$" }),
        Type.Integer({ minimum: 1, maximum: 999 }),
      ),
      capabilities: Type.Array(
        Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9-]+$" }),
        { maxItems: 100 },
      ),
      requestedScope: HostScope,
    },
    { additionalProperties: false },
  ),
);

export const HostLeaveRequest = Envelope(
  "host.leave",
  1,
  Type.Object(
    {
      enrollmentGeneration: PosSeq,
      reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    },
    { additionalProperties: false },
  ),
);

export const HostLeaveReply = Envelope(
  "host.left",
  1,
  Type.Object(
    {
      hostId: Hex128,
      enrollmentGeneration: PosSeq,
      status: Type.Union([Type.Literal("revoked"), Type.Literal("already-revoked")]),
      revokedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);
```

## Boundary 2: Source observation intake

```ts
/**
 * Missing optional field = unknown (leaves existing hub fact intact).
 * Explicit `null` = confirmed absent / unassigned.
 */
export const TrackerObservedRequest = Envelope(
  "tracker.observed",
  1,
  Type.Object(
    {
      trackerInstanceId: IdToken,
      trackerNamespace: SubjectId,
      issueId: SubjectId,
      evidenceRevision: PosSeq,
      state: Type.Union([
        Type.Literal("open"),
        Type.Literal("in-progress"),
        Type.Literal("closed"),
        Type.Literal("cancelled"),
      ]),
      priority: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 10 }), Type.Null()])),
      assignee: Type.Optional(Type.Union([IdToken, Type.Null()])),
      labels: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 100 })),
      sourceUpdatedAtMs: EpochMs,
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const ForgeObservedRequest = Envelope(
  "forge.observed",
  1,
  Type.Object(
    {
      forgeId: IdToken,
      repoId: IdToken,
      pullId: SubjectId,
      evidenceRevision: PosSeq,
      state: Type.Union([
        Type.Literal("open"),
        Type.Literal("draft"),
        Type.Literal("closed"),
        Type.Literal("merged"),
      ]),
      headSha: GitSha40,
      baseSha: GitSha40,
      mergeability: Type.Optional(
        Type.Union([
          Type.Literal("mergeable"),
          Type.Literal("conflicting"),
          Type.Literal("unknown"),
        ]),
      ),
      mergeCommitSha: Type.Optional(Type.Union([GitSha40, Type.Null()])),
      sourceUpdatedAtMs: EpochMs,
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);
```

## Boundary 3: Viewer feed, CLI and operator requests

```ts
export const ViewerView = Type.Union([
  Type.Literal("work"),
  Type.Literal("merge"),
  Type.Literal("inbox"),
  Type.Literal("health"),
]);

export const ViewerBatchReply = Envelope(
  "viewer.batch",
  1,
  Type.Object(
    {
      fromCursor: CursorToken,
      cursor: CursorToken,
      streamSeq: NonNegSeq,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      reset: Type.Optional(Type.Boolean()),
      scopeInvalidation: Type.Optional(
        Type.Object(
          {
            repositories: Type.Array(RepoSlug, { maxItems: 500 }),
            hosts: Type.Array(Hex128, { maxItems: 500 }),
          },
          { additionalProperties: false },
        ),
      ),
      updates: Type.Array(
        Type.Object(
          {
            view: ViewerView,
            rowId: SubjectId,
            pullId: Type.Optional(SubjectId),
            issueId: Type.Optional(SubjectId),
            status: Type.String({ minLength: 1, maxLength: 64 }),
            evidenceRevision: PosSeq,
            readinessExpiresAtMs: Type.Optional(Type.Union([EpochMs, Type.Null()])),
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
      removals: Type.Array(
        Type.Object(
          {
            view: ViewerView,
            rowId: SubjectId,
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);

export const WorkOperatorRequest = <K extends "work.retry" | "work.hold" | "work.release" | "work.stop">(
  kind: K,
) =>
  Envelope(
    kind,
    1,
    Type.Object(
      {
        workId: SubjectId,
        expectedEvidenceRevision: PosSeq,
        idempotencyKey: SubjectId,
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
        ...(kind === "work.stop"
          ? {
              scope: Type.Union([
                Type.Literal("attempt"),
                Type.Literal("drive"),
                Type.Literal("stage"),
              ]),
            }
          : {}),
      },
      { additionalProperties: false },
    ),
  );

export const RequestRecordedReply = Envelope(
  "request.recorded",
  1,
  Type.Object(
    {
      requestId: IdToken,
      requestRevision: PosSeq,
      workId: SubjectId,
      expectedEvidenceRevision: PosSeq,
      recordedAtMs: EpochMs,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);
```

## Boundary 4: Hub and dispatcher

```ts
export const PrChangedEvent = Envelope(
  "pr.changed",
  1,
  Type.Object(
    {
      forgeId: IdToken,
      repoId: IdToken,
      pullId: SubjectId,
      evidenceRevision: PosSeq,
      fields: Type.Array(
        Type.Union([
          Type.Literal("head"),
          Type.Literal("base"),
          Type.Literal("mergeability"),
          Type.Literal("checks"),
          Type.Literal("reviews"),
          Type.Literal("threads"),
          Type.Literal("labels"),
          Type.Literal("state"),
        ]),
        { minItems: 1, maxItems: 16 },
      ),
    },
    { additionalProperties: false },
  ),
);

export const WorkOfferedEvent = Envelope(
  "work.offered",
  1,
  Type.Object(
    {
      offerId: Hex128,
      workId: SubjectId,
      workKind: Type.Union([
        Type.Literal("pickup"),
        Type.Literal("conflict"),
        Type.Literal("review"),
        Type.Literal("ci-repair"),
        Type.Literal("followup"),
        Type.Literal("owner-duty"),
      ]),
      evaluationGeneration: PosSeq,
      evidenceRevision: PosSeq,
      grantRevision: PosSeq,
      offerExpiresAtMs: EpochMs,
      priorityRank: Type.Integer({ minimum: 0, maximum: 1_000_000 }),
    },
    { additionalProperties: false },
  ),
);

export const HostAckRequest = Envelope(
  "host.ack",
  1,
  Type.Object(
    {
      ackCursor: CursorToken,
      ackStreamSeq: NonNegSeq,
    },
    { additionalProperties: false },
  ),
);

/** Layer 1 carries `X-Jig-Incarnation`; body MUST NOT duplicate `incarnation`. */
export const HostStatusRequest = Envelope(
  "host.status",
  1,
  Type.Object(
    {
      hostSampleSeq: PosSeq,
      freeSlots: Type.Integer({ minimum: 0, maximum: 1000 }),
      running: Type.Array(
        Type.Object(
          {
            workId: SubjectId,
            attempt: PosSeq,
            stage: Type.String({ minLength: 1, maxLength: 64 }),
          },
          { additionalProperties: false },
        ),
        { maxItems: 500 },
      ),
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const WorkClaimRequest = Envelope(
  "work.claim",
  1,
  Type.Object(
    {
      idempotencyKey: SubjectId,
      workId: SubjectId,
      offerId: Hex128,
      evaluationGeneration: PosSeq,
      expectedEvidenceRevision: PosSeq,
      grantRevision: PosSeq,
    },
    { additionalProperties: false },
  ),
);

export const WorkGrantedReply = Envelope(
  "work.granted",
  1,
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      snapshotId: IdToken,
      hostId: Hex128,
      incarnation: IdToken,
      grantRevision: PosSeq,
      authorityGeneration: PosSeq,
      leaseId: Hex128,
      expiresAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);

export const LeaseRenewRequest = Envelope(
  "lease.renew",
  1,
  Type.Object(
    {
      grantRevision: PosSeq,
      workLeases: Type.Array(Hex128, { maxItems: 200 }),
      ownerLeases: Type.Optional(Type.Array(Hex128, { maxItems: 200 })),
    },
    { additionalProperties: false },
  ),
);

export const WorkResultRequest = Envelope(
  "work.result",
  1,
  Type.Object(
    {
      idempotencyKey: SubjectId,
      workId: SubjectId,
      attempt: PosSeq,
      leaseId: Hex128,
      evidenceRevision: PosSeq,
      outcome: Type.Union([
        Type.Literal("proposed"),
        Type.Literal("completed"),
        Type.Literal("refused"),
        Type.Literal("failed"),
        Type.Literal("aborted"),
      ]),
      exitCode: Type.Integer({ minimum: 0, maximum: 255 }),
      patchDigest: Type.Union([Sha256Digest, Type.Null()]),
      refusalCode: Type.Optional(ErrorCode),
      startedAtMs: EpochMs,
      endedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);
```

## Boundary 5: Local worker work orders (strictly zero `leaseId`)

```ts
/**
 * Closed work-order object with `additionalProperties: false`.
 * `leaseId` is intentionally absent so any leak from dispatcher to worker fails validation.
 */
export const ConflictResolveOrder = Envelope(
  "conflict.resolve",
  1,
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      evidenceRevision: PosSeq,
      snapshotId: IdToken,
      forgeId: IdToken,
      repoId: IdToken,
      pullId: SubjectId,
      headSha: GitSha40,
      baseSha: GitSha40,
      allowedOutputs: Type.Array(
        Type.Union([Type.Literal("patch"), Type.Literal("evidence")]),
        { minItems: 1, maxItems: 8 },
      ),
      deadlineAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const ConflictProposedReply = Envelope(
  "conflict.proposed",
  1,
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      evidenceRevision: PosSeq,
      snapshotId: IdToken,
      patchId: IdToken,
      patchDigest: Sha256Digest,
      evidenceId: IdToken,
    },
    { additionalProperties: false },
  ),
  { isReply: true },
);
```

## Boundary 6: Unified `effect.*` admission and D2 reconciliation

```ts
export const EffectKind = Type.Union([
  Type.Literal("launch"),
  Type.Literal("git.push"),
  Type.Literal("forge.write"),
  Type.Literal("tracker.write"),
  Type.Literal("pr.merge"),
]);

export const EffectReserveRequest = Envelope(
  "effect.reserve",
  1,
  Type.Object(
    {
      idempotencyKey: SubjectId,
      workId: SubjectId,
      attempt: PosSeq,
      leaseId: Hex128,
      grantRevision: PosSeq,
      expectedEvidenceRevision: PosSeq,
      effectKind: EffectKind,
      effectDigest: Sha256Digest,
      patchDigest: Type.Optional(Sha256Digest),
      expectedHeadSha: Type.Optional(GitSha40),
      branch: Type.Optional(Type.String({ minLength: 1, maxLength: 255 })),
    },
    { additionalProperties: false },
  ),
);

export const EffectConsumeRequest = Envelope(
  "effect.consume",
  1,
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      leaseId: Hex128,
      grantRevision: PosSeq,
      expectedEvidenceRevision: PosSeq,
      reservationId: Hex128,
      invocationId: Hex128,
    },
    { additionalProperties: false },
  ),
);

export const EffectStatusRequest = Envelope(
  "effect.status",
  1,
  Type.Object(
    {
      reservationId: Hex128,
    },
    { additionalProperties: false },
  ),
);

const LocalBurnAttestation = Type.Object(
  {
    kind: Type.Literal("local-burn-attestation"),
    incarnation: IdToken,
    invocationId: Hex128,
    burnedAtMs: EpochMs,
    signature: Base64UrlToken,
  },
  { additionalProperties: false },
);

const NewIncarnationProof = Type.Object(
  {
    kind: Type.Literal("new-incarnation"),
    previousIncarnation: IdToken,
    currentIncarnation: IdToken,
  },
  { additionalProperties: false },
);

const AbsenceConfirmation = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("runtime-absent"),
      Type.Literal("forge-head-unchanged"),
      Type.Literal("source-absent"),
    ]),
    checkedAtMs: EpochMs,
    observedHeadSha: Type.Optional(GitSha40),
    observedProcesses: Type.Optional(Type.Integer({ minimum: 0, maximum: 0 })),
  },
  { additionalProperties: false },
);

export const EffectReconcileRequest = Envelope(
  "effect.reconcile",
  1,
  Type.Union([
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("confirmed-applied"),
        checkedAtMs: EpochMs,
        observedHeadSha: Type.Optional(GitSha40),
        appliedRef: Type.Optional(SubjectId),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("confirmed-absent"),
        senderProof: Type.Union([LocalBurnAttestation, NewIncarnationProof]),
        absenceProof: AbsenceConfirmation,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("operator-resolved"),
        operatorId: SubjectId,
        decision: Type.Union([Type.Literal("applied"), Type.Literal("absent")]),
        reason: Type.String({ minLength: 1, maxLength: 512 }),
        resolvedAtMs: EpochMs,
      },
      { additionalProperties: false },
    ),
  ]),
);
```
