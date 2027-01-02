# Hosted Hub Protocol — TypeBox Blueprint (`packages/protocol`)

> Frozen design input: the blueprint the first declarations were written
> from, kept as the reasoning behind them and digested into the
> [contract input set](contract-inputs.json). It is no longer the source. The
> declarations live in
> [packages/protocol/src/contract/](../../packages/protocol/src/contract/)
> (the `typebox` package, which replaces the `@sinclair/typebox` imports
> below), the generated schemas must reproduce [schemas/](schemas/) and the
> operation registry in [schemas/registry.json](schemas/registry.json), and
> `bun tools/design/verify-hub-contract.ts` holds them to it (see
> [the contract](../../packages/README.md#the-hosted-hub-contract)). Where a
> listing below and a declaration differ, the declaration and the frozen
> schemas decide. The definitions map to the schema files using
> `additionalProperties: false` on closed objects, `lowerCamelCase` property
> names, and integer epoch millisecond (`*AtMs`) timestamps.

---

## 1. Shared primitives, idempotency classes, headers and error envelope (`common.schema.json`)

```ts
import { type TSchema, Type } from "@sinclair/typebox";

export const IdToken = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9._-]+$",
});

export const SubjectId = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9._:/-]+$",
});

export const Hex128 = Type.String({
  minLength: 32,
  maxLength: 32,
  pattern: "^[a-f0-9]{32}$",
});

export const TraceIdHex = Type.String({
  minLength: 32,
  maxLength: 32,
  pattern: "^(?!0{32}$)[a-f0-9]{32}$",
});

export const SpanIdHex = Type.String({
  minLength: 16,
  maxLength: 16,
  pattern: "^(?!0{16}$)[a-f0-9]{16}$",
});

export const TraceparentHeader = Type.String({
  minLength: 55,
  maxLength: 55,
  pattern: "^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$",
});

export const GitSha40 = Type.String({
  minLength: 40,
  maxLength: 40,
  pattern: "^[a-f0-9]{40}$",
});

export const NullableGitSha40 = Type.Union([GitSha40, Type.Null()]);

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

export const BranchName = Type.String({ minLength: 1, maxLength: 255 });

export const RelativePath = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^(?!.*\\.\\.)[A-Za-z0-9._/-]+$",
});

export const EpochMs = Type.Integer({
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
});

export const DurationMs = Type.Integer({ minimum: 0, maximum: 86_400_000 });
export const PosSeq = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
export const NonNegSeq = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });

export const NullableString = Type.Union([
  Type.String({ minLength: 1, maxLength: 256 }),
  Type.Null(),
]);
export const NullableSubjectId = Type.Union([SubjectId, Type.Null()]);
export const NullableCursorToken = Type.Union([CursorToken, Type.Null()]);
export const NullableEpochMs = Type.Union([EpochMs, Type.Null()]);

export const HubCircuitBreakers = Type.Object(
  {
    complete: Type.Boolean(),
    holds: Type.Array(
      Type.Object(
        {
          scopeId: IdToken,
          cause: Type.Union([Type.Literal("unreachable"), Type.Literal("server-fault")]),
          heldSinceAtMs: EpochMs,
          recovery: Type.Union([
            Type.Object(
              { state: Type.Literal("open"), nextProbeAtMs: EpochMs },
              { additionalProperties: false },
            ),
            Type.Object(
              { state: Type.Literal("half-open"), probeExpiresAtMs: EpochMs },
              { additionalProperties: false },
            ),
            Type.Object(
              { state: Type.Literal("operator") },
              { additionalProperties: false },
            ),
          ]),
        },
        { additionalProperties: false },
      ),
      { maxItems: 64 },
    ),
  },
  { additionalProperties: false },
);

export const NullableDurationMs = Type.Union([DurationMs, Type.Null()]);
export const NullableNonNegSeq = Type.Union([NonNegSeq, Type.Null()]);

export const ReplyMeta = Type.Object(
  {
    serverTimeMs: EpochMs,
    traceId: TraceIdHex,
    spanId: Type.Optional(SpanIdHex),
    requestId: Type.Optional(IdToken),
    retryMs: Type.Optional(NullableDurationMs),
  },
  { additionalProperties: false },
);

export const PageInfo = Type.Object(
  {
    limit: Type.Integer({ minimum: 1, maximum: 200 }),
    nextCursor: NullableCursorToken,
    hasMore: Type.Boolean(),
    watermarkRevision: NonNegSeq,
    totalEstimate: NullableNonNegSeq,
  },
  { additionalProperties: false },
);

export function PagedCollection<T extends TSchema>(itemSchema: T) {
  return Type.Object(
    {
      items: Type.Array(itemSchema, { maxItems: 200 }),
      page: PageInfo,
    },
    { additionalProperties: false },
  );
}

export const SortDirection = Type.Union([
  Type.Literal("asc"),
  Type.Literal("desc"),
]);

export const NullableLineNumber = Type.Union([
  Type.Integer({ minimum: 1, maximum: 10_000_000 }),
  Type.Null(),
]);

export const ReviewActorKind = Type.Union([
  Type.Literal("human"), Type.Literal("bot"), Type.Literal("app"), Type.Literal("unknown"),
]);
export const ApprovalCoverage = Type.Union([
  Type.Literal("complete"), Type.Literal("partial"), Type.Literal("unknown"),
]);
export const ForgeDecision = Type.Union([
  Type.Literal("approved"), Type.Literal("changes-requested"), Type.Literal("review-required"),
  Type.Literal("none"), Type.Literal("unavailable"),
]);
const approvalStamp = { eventId: SubjectId, revision: PosSeq, occurredAtMs: EpochMs };
const approvalActors = {
  reviewerId: SubjectId, reviewerKind: ReviewActorKind, actorId: SubjectId, actorKind: ReviewActorKind,
};
export const ApprovalReviewEvent = Type.Object({
  ...approvalStamp, ...approvalActors, reviewId: SubjectId,
  action: Type.Union([
    Type.Literal("approved"), Type.Literal("changes-requested"), Type.Literal("commented"),
    Type.Literal("dismissed"), Type.Literal("superseded"),
  ]),
  reviewedHeadSha: NullableGitSha40,
}, { additionalProperties: false });
export const ApprovalRequestEvent = Type.Object({
  ...approvalStamp, ...approvalActors, requestId: SubjectId,
  action: Type.Union([Type.Literal("requested"), Type.Literal("rerequested"), Type.Literal("request-removed")]),
  requestedHeadSha: NullableGitSha40,
}, { additionalProperties: false });
export const ApprovalRequirementEvent = Type.Object({
  ...approvalStamp, action: Type.Literal("requirements-changed"), requirementsDigest: Sha256Digest,
}, { additionalProperties: false });
export const ApprovalEvidence = Type.Object({
  baseRef: BranchName,
  forgeDecision: ForgeDecision, coverage: ApprovalCoverage,
  decisionChangedAtMs: Type.Optional(EpochMs), requirementsDigest: Type.Optional(Sha256Digest),
  historySnapshot: Type.Optional(Type.Object({
    snapshotDigest: Sha256Digest,
    page: NonNegSeq,
    totalPages: Type.Integer({ minimum: 1, maximum: 1024 }),
    complete: Type.Boolean(),
  }, { additionalProperties: false })),
  events: Type.Array(Type.Union([ApprovalReviewEvent, ApprovalRequestEvent, ApprovalRequirementEvent]),
    { minItems: 0, maxItems: 64 }),
}, { additionalProperties: false });

export const ReviewPage = Type.Object(
  { inventoryDigest: Sha256Digest, offset: NonNegSeq, total: Type.Integer({ minimum: 0, maximum: 10_000 }) },
  { additionalProperties: false },
);

const summaryIdentity = {
  sourceKind: Type.Union([Type.Literal("review-body"), Type.Literal("summary-comment")]),
  sourceId: SubjectId,
  sourceRevision: PosSeq,
  findingId: SubjectId,
};

export const ReviewSummaryFinding = Type.Object(
  {
    ...summaryIdentity,
    authorId: SubjectId,
    body: Type.String({ minLength: 1, maxLength: 8192 }),
  },
  { additionalProperties: false },
);

export const SourceComment = Type.Object(
  {
    author: Type.String({ minLength: 1, maxLength: 128 }),
    body: Type.String({ minLength: 1, maxLength: 8192 }),
    createdAtMs: EpochMs,
  },
  { additionalProperties: false },
);

export const LabelFilter = Type.Object(
  {
    any: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        minItems: 1,
        maxItems: 20,
      }),
    ),
    all: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        minItems: 1,
        maxItems: 20,
      }),
    ),
    none: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
        minItems: 1,
        maxItems: 20,
      }),
    ),
  },
  { additionalProperties: false },
);

export const WorkflowState = Type.Union([
  Type.Literal("done"),
  Type.Literal("in-progress"),
  Type.Literal("queued"),
  Type.Literal("blocked"),
  Type.Literal("backlogged"),
  Type.Literal("cancelled"),
]);

export const DriveState = Type.Union([
  Type.Literal("driving"),
  Type.Literal("parked"),
  Type.Literal("stale"),
  Type.Literal("converged"),
  Type.Literal("ready"),
  Type.Literal("checking"),
  Type.Literal("stopped"),
  Type.Literal("held"),
]);

export const BlockerKind = Type.Union([
  Type.Literal("human-decision"),
  Type.Literal("conflict"),
  Type.Literal("ci-failing"),
  Type.Literal("stopped"),
  Type.Literal("hold"),
  Type.Literal("review-needed"),
  Type.Literal("dependency-blocked"),
]);

export const MergeReadiness = Type.Union([
  Type.Literal("ready"),
  Type.Literal("checking"),
  Type.Literal("blocked"),
]);

export const LinkSource = Type.Union([
  Type.Literal("tracker"),
  Type.Literal("pr-body"),
  Type.Literal("dispatcher"),
  Type.Literal("manual"),
]);

export const IssueDependencyRef = Type.Object(
  {
    trackerInstanceId: SubjectId,
    namespace: SubjectId,
    issueId: SubjectId,
    issueKey: SubjectId,
  },
  { additionalProperties: false },
);

export const IdempotencyClass = Type.Union([
  Type.Literal("read-idempotent"),
  Type.Literal("state-idempotent"),
  Type.Literal("keyed-replay"),
  Type.Literal("at-most-once-no-retry"),
  Type.Literal("local-one-use-handoff"),
]);

export const CiProvider = Type.Union([
  Type.Literal("github-actions"),
  Type.Literal("buildkite"),
  Type.Literal("circleci"),
  Type.Literal("jenkins"),
  Type.Literal("custom"),
]);

export const DutyKind = Type.Union([
  Type.Literal("notice"),
  Type.Literal("labels"),
  Type.Literal("board"),
  Type.Literal("steward"),
  Type.Literal("reflection"),
  Type.Literal("epic-accept"),
  Type.Literal("followup-settle"),
  Type.Literal("red-base-check"),
  Type.Literal("release-tag"),
  Type.Literal("progress-review"),
  Type.Literal("conflict-rate-refresh"),
]);

export const ArtifactKind = Type.Union([
  Type.Literal("patch"),
  Type.Literal("pr-draft"),
  Type.Literal("review-reply"),
  Type.Literal("followup-verdict"),
  Type.Literal("tracker-update"),
  Type.Literal("evidence"),
  Type.Literal("log-summary"),
  Type.Literal("steward-record"),
]);

export const ErrorCode = Type.Union([
  Type.Literal("invalid-request"),
  Type.Literal("digest-mismatch"),
  Type.Literal("invalid-cursor"),
  Type.Literal("cursor-invalid"),
  Type.Literal("unauthorized"),
  Type.Literal("signature-invalid"),
  Type.Literal("signature-expired"),
  Type.Literal("nonce-reused"),
  Type.Literal("credential-revoked"),
  Type.Literal("token-revoked"),
  Type.Literal("credential-suspended"),
  Type.Literal("csrf-failed"),
  Type.Literal("instance-mismatch"),
  Type.Literal("outside-scope"),
  Type.Literal("grant-stale"),
  Type.Literal("grant-changed"),
  Type.Literal("owner-ineligible"),
  Type.Literal("authority-unverified"),
  Type.Literal("effect-forbidden"),
  Type.Literal("not-found"),
  Type.Literal("unknown-target"),
  Type.Literal("method-not-allowed"),
  Type.Literal("stale-revision"),
  Type.Literal("stale-generation"),
  Type.Literal("stale-recovery-epoch"),
  Type.Literal("incarnation-fenced"),
  Type.Literal("key-reused"),
  Type.Literal("offer-expired"),
  Type.Literal("lease-lost"),
  Type.Literal("lease-expired"),
  Type.Literal("attempt-closed"),
  Type.Literal("proposal-mismatch"),
  Type.Literal("exclusivity-held"),
  Type.Literal("already-consumed"),
  Type.Literal("reservation-expired"),
  Type.Literal("reconciliation-proof-invalid"),
  Type.Literal("scan-boundary-expired"),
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

export const ViewerCapability = Type.Union([
  Type.Literal("work.read"),
  Type.Literal("health.read"),
  Type.Literal("fleet.read"),
  Type.Literal("work.operate"),
  Type.Literal("fleet.admin"),
  Type.Literal("work.merge"),
  Type.Literal("hub.export"),
  Type.Literal("teams.configure"),
]);

export const ActorAttribution = Type.Object(
  {
    sourceSystem: Type.Union([
      Type.Literal("github"),
      Type.Literal("linear"),
      Type.Literal("hub"),
      Type.Literal("local"),
      Type.Literal("integration"),
    ]),
    externalActorId: Type.String({ minLength: 1, maxLength: 128 }),
    principalId: NullableSubjectId,
  },
  { additionalProperties: false },
);

export const ContextBundleRole = Type.Union([
  Type.Literal("rules"),
  Type.Literal("skills"),
  Type.Literal("docs"),
  Type.Literal("knowledge"),
  Type.Literal("tools"),
]);

export const ContextBundleRef = Type.Object(
  {
    bundleId: IdToken,
    repoId: RepoSlug,
    commitSha: GitSha40,
    digest: Sha256Digest,
    role: ContextBundleRole,
  },
  { additionalProperties: false },
);

export const AppliedContextBundle = Type.Object(
  {
    bundleId: IdToken,
    repoId: RepoSlug,
    commitSha: GitSha40,
    digest: Sha256Digest,
  },
  { additionalProperties: false },
);

export const ConnectorProfileId = Type.String({
  minLength: 3,
  maxLength: 128,
  pattern: "^[a-z][a-z0-9-]*:[a-z0-9._-]+$",
});

export const TokenBreakdownEntry = Type.Object(
  {
    provider: Type.String({
      minLength: 1,
      maxLength: 64,
      pattern: "^[a-z][a-z0-9-]*$",
    }),
    model: Type.String({ minLength: 1, maxLength: 128 }),
    stage: Type.Optional(SubjectId),
    inputTokens: NonNegSeq,
    outputTokens: NonNegSeq,
    cacheReadTokens: Type.Optional(NonNegSeq),
    cacheWriteTokens: Type.Optional(NonNegSeq),
    reasoningTokens: Type.Optional(NonNegSeq),
    startedAtMs: EpochMs,
    endedAtMs: EpochMs,
    sourceEventId: Type.Optional(IdToken),
  },
  { additionalProperties: false },
);

export const UsageMetrics = Type.Object(
  {
    inputTokens: NonNegSeq,
    outputTokens: NonNegSeq,
    cachedInputTokens: Type.Optional(NonNegSeq),
    estimatedCostMicroUsd: Type.Optional(NonNegSeq),
    longCacheWriteTokens: Type.Optional(NonNegSeq),
    modelCalls: Type.Optional(NonNegSeq),
    cacheMisses: Type.Optional(NonNegSeq),
    turns: Type.Optional(NonNegSeq),
    tokenBreakdown: Type.Array(TokenBreakdownEntry, { minItems: 1, maxItems: 128 }),
  },
  { additionalProperties: false },
);

export const LearningSignal = Type.Object(
  {
    signalId: IdToken,
    category: Type.Union([
      Type.Literal("scaffolding"),
      Type.Literal("config"),
      Type.Literal("procedure"),
      Type.Literal("gate"),
      Type.Literal("rule"),
    ]),
    targetRef: SubjectId,
    summaryDigest: Sha256Digest,
    artifactId: Type.Optional(IdToken),
  },
  { additionalProperties: false },
);

export const HostScope = Type.Object(
  {
    repositories: Type.Array(RepoSlug, { maxItems: 500 }),
    queues: Type.Array(SubjectId, { maxItems: 500 }),
    integrationNamespaces: Type.Optional(Type.Array(SubjectId, { maxItems: 100 })),
    sourceBindings: Type.Optional(
      Type.Array(
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            scope: SubjectId,
            factFamilies: Type.Array(
              Type.Union([
                Type.Literal("tracker"),
                Type.Literal("forge"),
                Type.Literal("ci"),
                Type.Literal("inventory"),
              ]),
              { minItems: 1, maxItems: 16 },
            ),
            trackerFactFamilies: Type.Optional(
              Type.Array(
                Type.Union([
                  Type.Literal("issue-state"),
                  Type.Literal("assignee"),
                  Type.Literal("labels"),
                  Type.Literal("comments"),
                  Type.Literal("links"),
                ]),
                { minItems: 1, maxItems: 16 },
              ),
            ),
            ciProviders: Type.Optional(Type.Array(CiProvider, { minItems: 1, maxItems: 16 })),
          },
          { additionalProperties: false },
        ),
        { maxItems: 100 },
      ),
    ),
  },
  { additionalProperties: false },
);

export const Rfc9421HeaderContext = Type.Object(
  {
    instanceId: IdToken,
    credentialId: IdToken,
    incarnation: IdToken,
    authorityGeneration: PosSeq,
    recoveryEpoch: NonNegSeq,
    createdSec: NonNegSeq,
    expiresSec: PosSeq,
    nonce: Base64UrlToken,
    contentDigest: Type.String({
      minLength: 53,
      maxLength: 64,
      pattern: "^sha-256=:[A-Za-z0-9+/=]{43,44}:$",
    }),
    traceparent: Type.Optional(TraceparentHeader),
  },
  { additionalProperties: false },
);

export const SignedReplyHeaderContext = Type.Object(
  {
    status: Type.Integer({ minimum: 100, maximum: 599 }),
    instanceId: IdToken,
    recoveryEpoch: NonNegSeq,
    opKind: Type.String({ minLength: 1, maxLength: 64 }),
    opVersion: PosSeq,
    requestNonce: Type.Optional(Base64UrlToken),
    challenge: Type.Optional(Base64UrlToken),
    contentDigest: Type.String({
      minLength: 53,
      maxLength: 64,
      pattern: "^sha-256=:[A-Za-z0-9+/=]{43,44}:$",
    }),
    traceparent: Type.Optional(TraceparentHeader),
  },
  { additionalProperties: false },
);

export function RequestEnvelope<K extends string, P extends TSchema>(kind: K, payload: P) {
  return Type.Object(
    { kind: Type.Literal(kind), v: Type.Literal(1), id: IdToken, payload },
    { additionalProperties: false },
  );
}

export function ReplyEnvelope<K extends string, P extends TSchema>(kind: K, payload: P) {
  return Type.Object(
    {
      kind: Type.Literal(kind),
      v: Type.Literal(1),
      id: IdToken,
      replyTo: IdToken,
      meta: Type.Optional(ReplyMeta),
      payload,
    },
    { additionalProperties: false },
  );
}

export const ErrorEnvelope = Type.Object(
  {
    kind: Type.Literal("error"),
    v: Type.Literal(1),
    id: IdToken,
    replyTo: Type.Optional(IdToken),
    meta: Type.Optional(ReplyMeta),
    payload: Type.Object(
      {
        code: ErrorCode,
        reason: Type.String({ minLength: 1, maxLength: 512 }),
        retryMs: Type.Optional(DurationMs),
        traceId: Type.Optional(IdToken),
        details: Type.Optional(
          Type.Record(
            Type.String({ pattern: "^[a-z][A-Za-z0-9]{0,63}$" }),
            Type.Union([
              Type.String({ maxLength: 256 }),
              Type.Integer({
                minimum: -9007199254740991,
                maximum: 9007199254740991,
              }),
              Type.Boolean(),
              Type.Null(),
            ]),
            { maxProperties: 16 },
          ),
        ),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

/**
 * Shared runtime semantic invariants enforced alongside structural schema validation
 * across hub, dispatcher, viewer, and worker boundaries.
 */
export function assertSharedRuntimeSemantics(message: unknown): readonly string[] {
  const errors: string[] = [];
  if (typeof message !== "object" || message === null) return errors;
  const record = message as Record<string, unknown>;
  const payload =
    typeof record.payload === "object" && record.payload !== null
      ? (record.payload as Record<string, unknown>)
      : undefined;
  // Port checkReviewPage and checkDeliveryEvidence from
  // tools/design/hub-review-evidence.ts and hub-protocol-delivery.ts.
  // Validate raw worker snapshot files even without a payload envelope.
  const evidence: { rule: string; message: string }[] = [];
  checkReviewPage(message, evidence);
  // Port tools/design/hub-approval-evidence.ts for both intake and permitted history.
  if (payload) checkApprovalEvidence(record.kind, payload, evidence);
  if (payload) checkDeliveryEvidence(record.kind, payload, evidence);
  errors.push(...evidence.map((entry) => entry.rule));
  if (payload === undefined) return errors;
  // Use the retained parseAddress, formatAddress and checkParkedDecision
  // implementations from the shared address and decision modules.
  const meta = record.meta as Record<string, unknown> | undefined;
  const serverTime = Math.max(
    typeof payload.serverTimeMs === "number" ? payload.serverTimeMs : 0,
    typeof meta?.serverTimeMs === "number" ? meta.serverTimeMs : 0,
  );
  // Port tools/design/hub-viewer-approvals.ts for projection freshness and binding.
  const approvals: { rule: string; message: string }[] = [];
  checkViewerApprovals(payload, serverTime, approvals);
  errors.push(...approvals.map((entry) => entry.rule));
  // Validate viewer evidence on every projection after structural validation.
  for (const list of [payload.rows, payload.items, payload.updates, [payload.row]]) {
    if (!Array.isArray(list)) continue;
    for (const row of list) {
      if (!row) continue;
      if (row.issueRef && row.issueRef.issueKey !== row.issueKey) errors.push("viewer-issue-binding");
      const target = row.mergeTarget;
      if (target && (target.repoId !== row.repoId || target.prNumber !== row.prNumber ||
          target.evidenceRevision !== row.evidenceRevision || row.checking !== false ||
          row.mergeReadiness !== "ready" || typeof row.readinessExpiresAtMs !== "number" ||
          row.readinessExpiresAtMs <= serverTime)) {
        errors.push("viewer-merge-target");
      }
    }
  }
  for (const list of [payload.inbox, payload.inboxUpdates]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const d = item.decision;
      if (!d) continue;
      const parsed = parseAddress(d.receiver);
      const station = parsed.ok ? parsed.value.station : undefined;
      const pull = d.destination.kind === "pull";
      const key = pull ? String(d.destination.prNumber) : d.destination.issueRef.issueKey;
      const validStation = pull ? station === "drive" || station === "followup" : station === "pickup";
      if (!station || !validStation || d.receiver !== formatAddress({ station, repo: item.repoId, key }) ||
          checkParkedDecision(d.framing, d.framing.class).length > 0 ||
          item.category !== "needs-decision" || d.occurrenceId !== item.occurrenceId ||
          d.questionDigest !== item.questionDigest ||
          (d.destination.kind === "pull" && d.destination.repoId !== item.repoId) ||
          new TextEncoder().encode(JSON.stringify(d.framing)).length > 8192) {
        errors.push("viewer-decision-binding");
      }
    }
  }
  if (record.kind === "lease.renew") {
    const leases = Array.isArray(payload.leases) ? payload.leases.length : 0;
    const ownerLeases = Array.isArray(payload.ownerLeases) ? payload.ownerLeases.length : 0;
    if (leases + ownerLeases < 1 || leases + ownerLeases > 200) {
      errors.push("lease.renew aggregate leases + ownerLeases must be in 1..200");
    }
  }
  const usage =
    typeof payload.usage === "object" && payload.usage !== null
      ? (payload.usage as Record<string, unknown>)
      : undefined;
  if (usage && Array.isArray(usage.tokenBreakdown)) {
    usage.tokenBreakdown.forEach((entry, idx) => {
      if (typeof entry !== "object" || entry === null) return;
      const e = entry as Record<string, unknown>;
      if (typeof e.startedAtMs === "number" && typeof e.endedAtMs === "number" && e.endedAtMs < e.startedAtMs) {
        errors.push(`usage.tokenBreakdown[${idx}]: endedAtMs must be >= startedAtMs`);
      }
    });
  }
  if (typeof record.meta === "object" && record.meta !== null) {
    const metaRetry = (record.meta as Record<string, unknown>).retryMs;
    const payloadRetry = payload.retryMs;
    if (typeof metaRetry === "number" && typeof payloadRetry === "number" && metaRetry !== payloadRetry) {
      errors.push("reply meta.retryMs must equal payload.retryMs when both are present");
    }
  }
  if (record.kind === "duty.offered" && typeof payload.target === "object" && payload.target !== null) {
    const targetKind = (payload.target as Record<string, unknown>).dutyKind;
    if (typeof targetKind === "string" && payload.dutyKind !== targetKind) {
      errors.push("duty.offered target.dutyKind must equal payload.dutyKind");
    }
  }
  if (record.kind === "intake.inventory.submit" && payload.complete === true) {
    if (typeof payload.totalPages !== "number" || payload.totalPages !== payload.pageSeq) {
      errors.push("intake.inventory.submit with complete: true requires totalPages === pageSeq");
    }
  }
  if (
    record.kind === "effect.reconcile" &&
    payload.resolution === "confirmed-absent" &&
    typeof payload.absenceEvidence === "object" &&
    payload.absenceEvidence !== null
  ) {
    const ev = payload.absenceEvidence as Record<string, unknown>;
    if (
      ev.kind === "local-burn-attestation" &&
      typeof ev.checkpointSeq === "number" &&
      typeof ev.journalSeq === "number" &&
      ev.checkpointSeq < ev.journalSeq
    ) {
      errors.push("local-burn-attestation checkpointSeq must be >= journalSeq");
    }
  }
  if (record.kind === "host.batch" && Array.isArray(payload.events)) {
    for (const ev of payload.events) errors.push(...validateProtocolSemantics(ev));
  }
  if (record.kind === "host.resync" && Array.isArray(payload.activeOffers)) {
    for (const offer of payload.activeOffers) errors.push(...validateProtocolSemantics(offer));
  }
  return errors;
}
```

---

## 2. Boundary 1: Identity, Epoch, Enrollment, Policy Sync and Admin Controls (`identity.schema.json`)

```ts
export const EpochFetchRequest = RequestEnvelope(
  "epoch.fetch",
  Type.Object(
    {
      challenge: Base64UrlToken,
      expectedInstanceId: Type.Optional(IdToken),
    },
    { additionalProperties: false },
  ),
);

export const EpochCurrentReply = ReplyEnvelope(
  "epoch.current",
  Type.Object(
    {
      instanceId: IdToken,
      recoveryEpoch: NonNegSeq,
      quarantineActive: Type.Boolean(),
      quarantineEndsAtMs: Type.Optional(NullableEpochMs),
      issuedAtMs: EpochMs,
      challenge: Base64UrlToken,
      retryMs: Type.Optional(DurationMs),
    },
    { additionalProperties: false },
  ),
);

export const JoinStartRequest = RequestEnvelope(
  "join.start",
  Type.Object(
    {
      publicKey: Base64UrlToken,
      keyFingerprint: Sha256Digest,
      encryptionPublicKey: Base64UrlToken,
      encryptionKeyFingerprint: Sha256Digest,
      role: Type.Union([Type.Literal("dispatcher"), Type.Literal("integration")]),
      hostMode: Type.Union([Type.Literal("dispatcher"), Type.Literal("integration")]),
      hostKind: Type.Union([Type.Literal("personal"), Type.Literal("shared")]),
      totalSlots: Type.Integer({ minimum: 0, maximum: 200 }),
      label: Type.String({ minLength: 1, maxLength: 128 }),
      requestedScope: HostScope,
      challenge: Base64UrlToken,
    },
    { additionalProperties: false },
  ),
);

export const JoinStartedReply = ReplyEnvelope(
  "join.started",
  Type.Object(
    {
      joinId: Hex128,
      pollToken: Base64UrlToken,
      userCode: Type.String({ minLength: 6, maxLength: 32, pattern: "^[A-Z0-9-]+$" }),
      verificationUri: Type.String({ minLength: 8, maxLength: 512 }),
      pollIntervalMs: DurationMs,
      expiresAtMs: EpochMs,
      challenge: Base64UrlToken,
    },
    { additionalProperties: false },
  ),
);

export const JoinStatusRequest = RequestEnvelope(
  "join.status",
  Type.Object(
    { joinId: Hex128, pollToken: Base64UrlToken, challenge: Base64UrlToken },
    { additionalProperties: false },
  ),
);

export const JoinStatusReply = ReplyEnvelope(
  "join.status",
  Type.Union([
    Type.Object(
      {
        joinId: Hex128,
        status: Type.Literal("approved"),
        challenge: Base64UrlToken,
        joinGrantToken: CursorToken,
        redeemChallenge: Base64UrlToken,
        retryMs: Type.Optional(DurationMs),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        joinId: Hex128,
        status: Type.Union([
          Type.Literal("pending"),
          Type.Literal("denied"),
          Type.Literal("expired"),
        ]),
        challenge: Base64UrlToken,
        retryMs: Type.Optional(DurationMs),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const JoinRedeemRequest = RequestEnvelope(
  "join.redeem",
  Type.Object(
    {
      joinGrantToken: CursorToken,
      redeemChallenge: Base64UrlToken,
      initialIncarnation: IdToken,
      hostKeyFingerprint: Sha256Digest,
      encryptionKeyFingerprint: Sha256Digest,
      hubKeyFingerprint: Sha256Digest,
      hostProofSignature: Base64UrlToken,
    },
    { additionalProperties: false },
  ),
);

export const JoinRedeemedReply = ReplyEnvelope(
  "join.redeemed",
  Type.Object(
    {
      instanceId: IdToken,
      hostId: Hex128,
      activeIncarnation: IdToken,
      credentialId: IdToken,
      sealedCredential: Base64UrlToken,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scope: HostScope,
    },
    { additionalProperties: false },
  ),
);

export const HostHelloRequest = RequestEnvelope(
  "host.hello",
  Type.Object(
    {
      hostMode: Type.Union([Type.Literal("dispatcher"), Type.Literal("integration")]),
      packageDigest: Sha256Digest,
      protocolVersions: Type.Array(PosSeq, { minItems: 1, maxItems: 16 }),
      capabilities: Type.Array(SubjectId, { maxItems: 64 }),
      ownerEligible: Type.Boolean(),
      hostKind: Type.Optional(Type.Union([Type.Literal("personal"), Type.Literal("shared")])),
      totalSlots: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
      previousIncarnation: Type.Optional(IdToken),
      localHeldSummary: Type.Optional(
        Type.Object(
          {
            activeLeases: Type.Integer({ minimum: 0, maximum: 200 }),
            uncertainEffects: Type.Integer({ minimum: 0, maximum: 200 }),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

export const HostHelloReply = ReplyEnvelope(
  "host.hello",
  Type.Object(
    {
      instanceId: IdToken,
      hostId: Hex128,
      incarnation: IdToken,
      fencedIncarnation: Type.Optional(IdToken),
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      authorityGeneration: PosSeq,
      bindingAuthorityGenerations: Type.Optional(
        Type.Record(Type.String({ pattern: "^[a-z][A-Za-z0-9]{0,63}$" }), PosSeq, {
          maxProperties: 64,
        }),
      ),
      recoveryEpoch: NonNegSeq,
      quarantineActive: Type.Boolean(),
      quarantineEndsAtMs: Type.Optional(NullableEpochMs),
      scope: HostScope,
      manifestDigest: Sha256Digest,
      lastJournalCheckpointSeq: Type.Optional(NonNegSeq),
      lastAnchoredJournalSeq: Type.Optional(NonNegSeq),
      lastAnchoredTipDigest: Type.Optional(Sha256Digest),
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const CredentialRefreshRequest = RequestEnvelope(
  "credential.refresh",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      newPublicKey: Type.Optional(Base64UrlToken),
      newKeyFingerprint: Type.Optional(Sha256Digest),
      encryptionPublicKey: Type.Optional(Base64UrlToken),
      encryptionKeyFingerprint: Type.Optional(Sha256Digest),
    },
    {
      additionalProperties: false,
      dependentRequired: {
        newPublicKey: ["newKeyFingerprint"],
        newKeyFingerprint: ["newPublicKey"],
        encryptionPublicKey: ["encryptionKeyFingerprint"],
        encryptionKeyFingerprint: ["encryptionPublicKey"],
      },
    },
  ),
);

export const CredentialRefreshedReply = ReplyEnvelope(
  "credential.refreshed",
  Type.Object(
    {
      credentialId: IdToken,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      rotatedKey: Type.Boolean(),
      sealedCredential: Type.Optional(Base64UrlToken),
      priorCredentialGraceEndsAtMs: Type.Optional(EpochMs),
    },
    { additionalProperties: false },
  ),
);

export const HostLeaveRequest = RequestEnvelope(
  "host.leave",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      reason: Type.Union([
        Type.Literal("operator-leave"),
        Type.Literal("decommission"),
        Type.Literal("key-rotation-cleanup"),
      ]),
    },
    { additionalProperties: false },
  ),
);

export const HostLeftReply = ReplyEnvelope(
  "host.left",
  Type.Object(
    {
      hostId: Hex128,
      revokedAtMs: EpochMs,
      alreadyRevoked: Type.Boolean(),
      releasedLeaseCount: Type.Integer({ minimum: 0, maximum: 500 }),
    },
    { additionalProperties: false },
  ),
);

export const PolicyRules = Type.Object(
  {
    priorityOrder: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 16 }),
    ),
    overlapPolicy: Type.Optional(
      Type.Union([
        Type.Literal("block-same-area"),
        Type.Literal("allow-parallel"),
        Type.Literal("serial-repo"),
      ]),
    ),
    serialGroups: Type.Optional(Type.Array(SubjectId, { maxItems: 32 })),
    batchPickupEnabled: Type.Optional(Type.Boolean()),
    maxBatchItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  },
  { additionalProperties: false },
);

export const PolicySyncRequest = RequestEnvelope(
  "policy.sync",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      repo: RepoSlug,
      ownerLeaseId: Hex128,
      ownerGeneration: PosSeq,
      defaultBranch: BranchName,
      defaultBranchSha: GitSha40,
      policyDigest: Sha256Digest,
      policyVersion: PosSeq,
      mergeDelegated: Type.Optional(Type.Boolean()),
      allowedProcedures: Type.Optional(Type.Array(SubjectId, { maxItems: 64 })),
      policyRules: Type.Optional(PolicyRules),
      contextBundles: Type.Optional(Type.Array(ContextBundleRef, { maxItems: 32 })),
      requiredConnectors: Type.Optional(Type.Array(ConnectorProfileId, { maxItems: 32 })),
    },
    { additionalProperties: false },
  ),
);

export const PolicySyncedReply = ReplyEnvelope(
  "policy.synced",
  Type.Object(
    {
      repo: RepoSlug,
      policyDigest: Sha256Digest,
      acceptedAtMs: EpochMs,
      changed: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
);

export const HealthCheckReply = Type.Object(
  {
    kind: Type.Literal("health.status"),
    v: Type.Literal(1),
    id: IdToken,
    meta: Type.Optional(ReplyMeta),
    payload: Type.Object(
      {
        status: Type.Union([
          Type.Literal("ok"),
          Type.Literal("quarantine"),
          Type.Literal("degraded"),
          Type.Literal("paused"),
        ]),
        instanceId: IdToken,
        recoveryEpoch: NonNegSeq,
        hubCircuitBreakers: HubCircuitBreakers,
        quarantineActive: Type.Boolean(),
        serverTimeMs: EpochMs,
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ViewerTokenClass = Type.Union([
  Type.Literal("human-cli"),
  Type.Literal("human-mcp"),
  Type.Literal("service-read"),
]);

export const ViewerTokenIssueRequest = RequestEnvelope(
  "viewer.token.issue",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      label: Type.String({ minLength: 1, maxLength: 128 }),
      tokenClass: ViewerTokenClass,
      capabilities: Type.Array(ViewerCapability, { minItems: 1, maxItems: 8 }),
      repositories: Type.Optional(Type.Array(RepoSlug, { maxItems: 500 })),
      ttlMs: DurationMs,
      clientCorrelationId: Type.Optional(IdToken),
      forAgent: Type.Optional(
        Type.Object(
          {
            createTopics: Type.Boolean(),
            topics: Type.Optional(Type.Array(SubjectId, { maxItems: 50 })),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

/** Who a token is for: an agent, or `null` for a program. */
export const AgentTermsShown = Type.Union([
  Type.Object(
    {
      createTopics: Type.Boolean(),
      namedTopics: Type.Integer({ minimum: 0, maximum: 50 }),
    },
    { additionalProperties: false },
  ),
  Type.Null(),
]);

export const ViewerTokenIssuedReply = ReplyEnvelope(
  "viewer.token.issued",
  Type.Object(
    {
      tokenId: Hex128,
      token: CursorToken,
      tokenClass: ViewerTokenClass,
      capabilities: Type.Array(ViewerCapability, { minItems: 1, maxItems: 8 }),
      repositories: Type.Optional(Type.Array(RepoSlug, { maxItems: 500 })),
      grantRevision: PosSeq,
      clientCorrelationId: Type.Optional(IdToken),
      expiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
      forAgent: Type.Optional(AgentTermsShown),
    },
    { additionalProperties: false },
  ),
);

export const ViewerTokenRefreshRequest = RequestEnvelope(
  "viewer.token.refresh",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      tokenId: Hex128,
      clientCorrelationId: Type.Optional(IdToken),
    },
    { additionalProperties: false },
  ),
);

export const ViewerTokenRevokeRequest = RequestEnvelope(
  "viewer.token.revoke",
  Type.Object({ idempotencyKey: SubjectId, tokenId: Hex128 }, { additionalProperties: false }),
);

export const ViewerTokenRevokedReply = ReplyEnvelope(
  "viewer.token.revoked",
  Type.Object(
    { tokenId: Hex128, revokedAtMs: EpochMs, alreadyRevoked: Type.Boolean() },
    { additionalProperties: false },
  ),
);

export const ViewerTokenListRequest = RequestEnvelope(
  "viewer.token.list",
  Type.Object(
    {
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      pageCursor: Type.Optional(CursorToken),
    },
    { additionalProperties: false },
  ),
);

export const ViewerTokenListReply = ReplyEnvelope(
  "viewer.token.list",
  Type.Object(
    {
      items: Type.Array(
        Type.Object(
          {
            tokenId: Hex128,
            clientCorrelationId: Type.Optional(IdToken),
            tokenClass: Type.Union([
              Type.Literal("human-cli"),
              Type.Literal("human-mcp"),
              Type.Literal("service-read"),
            ]),
            capabilities: Type.Array(ViewerCapability, { minItems: 1, maxItems: 8 }),
            repositories: Type.Optional(Type.Array(RepoSlug, { maxItems: 500 })),
            createdAtMs: EpochMs,
            expiresAtMs: EpochMs,
            revokedAtMs: NullableEpochMs,
            forAgent: Type.Optional(AgentTermsShown),
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
      page: PageInfo,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const HubVersionRequest = RequestEnvelope(
  "hub.version",
  Type.Object({}, { additionalProperties: false }),
);

/** What the hub's build wrote into its program (`OP-ID-15`). */
export const HubVersionReply = ReplyEnvelope(
  "hub.version",
  Type.Object(
    {
      version: Type.Union([
        Type.String({
          pattern: "^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}$",
          maxLength: 29,
        }),
        Type.Null(),
      ]),
      commit: NullableGitSha40,
      uncommittedChanges: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
);

/** Server Admin CLI commands for repo/hub-wide stop and release (`OP-ID-14`). */
export const AdminStopCommand = RequestEnvelope(
  "admin.stop",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      scope: Type.Union([Type.Literal("repo"), Type.Literal("hub")]),
      targetId: SubjectId,
      operatorId: SubjectId,
      reason: Type.String({ minLength: 1, maxLength: 256 }),
      stoppedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const AdminReleaseCommand = RequestEnvelope(
  "admin.release",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      scope: Type.Union([Type.Literal("repo"), Type.Literal("hub")]),
      targetId: SubjectId,
      operatorId: SubjectId,
      reason: Type.String({ minLength: 1, maxLength: 256 }),
      releasedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);
```

---

## 3. Boundary 2: Source Observations and Inventory Baseline (`sources.schema.json`)

```ts
const EvidenceCoverage = Type.Union([
  Type.Literal("complete"), Type.Literal("partial"), Type.Literal("unknown"),
]);
const eventStamp = { eventId: SubjectId, revision: PosSeq, occurredAtMs: EpochMs };
export const WorkflowTransition = Type.Object({
  ...eventStamp,
  eventKind: Type.Literal("workflow"),
  state: Type.String({ minLength: 1, maxLength: 64 }),
}, { additionalProperties: false });
export const ScopeRevision = Type.Object({
  ...eventStamp,
  eventKind: Type.Literal("scope"),
  criteriaDigest: Sha256Digest,
  actor: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  requiredPulls: Type.Array(Type.Object({
    forgeId: SubjectId, repo: RepoSlug, prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  }, { additionalProperties: false }), { minItems: 0, maxItems: 64, uniqueItems: true }),
}, { additionalProperties: false });
export const DeliveryHistory = Type.Object({
  coverage: EvidenceCoverage,
  events: Type.Array(Type.Union([WorkflowTransition, ScopeRevision]), { minItems: 1, maxItems: 64 }),
}, { additionalProperties: false });
export const LandedChange = Type.Object({
  ...eventStamp, beforeSha: GitSha40, afterSha: GitSha40,
}, { additionalProperties: false });

export const TrackerObservation = Type.Object(
  {
    sourceInstanceId: SubjectId,
    namespace: Type.Optional(SubjectId),
    itemId: SubjectId,
    issueKey: Type.Optional(SubjectId),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
    sourceRevision: PosSeq,
    observedAtMs: EpochMs,
    state: Type.String({ minLength: 1, maxLength: 64 }),
    deliveryHistory: Type.Optional(DeliveryHistory),
    workflowState: Type.Optional(WorkflowState),
    epicId: Type.Optional(NullableSubjectId),
    parentIssueId: Type.Optional(NullableSubjectId),
    blockedBy: Type.Optional(Type.Array(IssueDependencyRef, { maxItems: 64 })),
    closedAtMs: Type.Optional(NullableEpochMs),
    assignee: Type.Optional(NullableString),
    priority: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()])),
    issueLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    actorAttribution: Type.Optional(ActorAttribution),
  },
  { additionalProperties: false },
);

export const TrackerObservedRequest = RequestEnvelope(
  "tracker.observed",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      observations: Type.Array(TrackerObservation, { minItems: 1, maxItems: 100 }),
    },
    { additionalProperties: false },
  ),
);

export const ForgeObservation = Type.Object(
  {
    sourceInstanceId: SubjectId,
    repo: RepoSlug,
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
    sourceRevision: PosSeq,
    observedAtMs: EpochMs,
    headSha: GitSha40,
    baseSha: GitSha40,
    state: Type.Optional(
      Type.Union([Type.Literal("open"), Type.Literal("merged"), Type.Literal("closed")]),
    ),
    mergeableState: Type.Union([
      Type.Literal("clean"),
      Type.Literal("dirty"),
      Type.Literal("blocked"),
      Type.Literal("behind"),
      Type.Literal("unknown"),
    ]),
    unresolvedThreadCount: Type.Integer({ minimum: 0, maximum: 1000 }),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
    author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    requestedReviewers: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
    ),
    isDraft: Type.Optional(Type.Boolean()),
    commentCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    additions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    deletions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    changedFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    pullLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    approvalEvidence: Type.Optional(ApprovalEvidence),
    landed: Type.Optional(LandedChange),
    requiredChecksPassed: Type.Optional(Type.Boolean()),
    actorAttribution: Type.Optional(ActorAttribution),
  },
  { additionalProperties: false },
);

export const ForgeObservedRequest = RequestEnvelope(
  "forge.observed",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      observations: Type.Array(ForgeObservation, { minItems: 1, maxItems: 50 }),
    },
    { additionalProperties: false },
  ),
);

export const CiObservation = Type.Object(
  {
    sourceInstanceId: SubjectId,
    repo: RepoSlug,
    provider: CiProvider,
    runId: IdToken,
    runAttempt: PosSeq,
    headSha: GitSha40,
    checkName: Type.String({ minLength: 1, maxLength: 128 }),
    sourceRevision: PosSeq,
    observedAtMs: EpochMs,
    status: Type.Union([
      Type.Literal("queued"),
      Type.Literal("running"),
      Type.Literal("passed"),
      Type.Literal("failed"),
      Type.Literal("cancelled"),
    ]),
    conclusionUrl: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
  },
  { additionalProperties: false },
);

export const CiObservedRequest = RequestEnvelope(
  "ci.observed",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      observations: Type.Array(CiObservation, { minItems: 1, maxItems: 100 }),
    },
    { additionalProperties: false },
  ),
);

export const IntakeInventoryStartRequest = RequestEnvelope(
  "intake.inventory.start",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      sourceInstanceId: SubjectId,
      scope: SubjectId,
      factFamily: Type.Union([
        Type.Literal("tracker"),
        Type.Literal("forge"),
        Type.Literal("ci"),
      ]),
    },
    { additionalProperties: false },
  ),
);

export const IntakeInventoryBoundaryReply = ReplyEnvelope(
  "intake.inventory.boundary",
  Type.Object(
    {
      scanBoundaryId: Hex128,
      sourceInstanceId: SubjectId,
      scope: SubjectId,
      grantRevision: PosSeq,
      baselineEvidenceRevision: PosSeq,
      issuedAtMs: EpochMs,
      expiresAtMs: EpochMs,
      maxPageItems: Type.Integer({ minimum: 1, maximum: 500 }),
    },
    { additionalProperties: false },
  ),
);

export const IntakeInventorySubmitRequest = RequestEnvelope(
  "intake.inventory.submit",
  Type.Union([
    Type.Object(
      {
        idempotencyKey: SubjectId,
        scanBoundaryId: Hex128,
        grantRevision: PosSeq,
        pageSeq: PosSeq,
        totalPages: Type.Optional(PosSeq),
        complete: Type.Boolean(),
        consistencyMode: Type.Literal("individually-confirmed"),
        presentIds: Type.Array(SubjectId, { maxItems: 500 }),
        snapshotToken: IdToken,
        candidateDeletions: Type.Optional(
          Type.Array(
            Type.Object(
              {
                subjectId: SubjectId,
                lastKnownSourceRevision: PosSeq,
                observedAbsentAtMs: EpochMs,
                scanBoundaryId: Hex128,
              },
              { additionalProperties: false },
            ),
            { maxItems: 100 },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        scanBoundaryId: Hex128,
        grantRevision: PosSeq,
        pageSeq: PosSeq,
        totalPages: Type.Optional(PosSeq),
        complete: Type.Boolean(),
        consistencyMode: Type.Literal("consistent-snapshot"),
        presentIds: Type.Array(SubjectId, { maxItems: 500 }),
        snapshotToken: IdToken,
        providerSnapshotAttestation: Type.Optional(
          Type.Object(
            {
              providerId: SubjectId,
              sourceInstanceId: SubjectId,
              scope: SubjectId,
              scanBoundaryId: Hex128,
              baselineEvidenceRevision: PosSeq,
              pageChainDigest: Sha256Digest,
              totalPages: PosSeq,
              completenessScope: Type.Literal("full-scope-complete"),
              generatedAtMs: EpochMs,
              providerSignature: Base64UrlToken,
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const IntakeAcceptedReply = ReplyEnvelope(
  "intake.accepted",
  Type.Object(
    {
      acceptedCount: Type.Integer({ minimum: 0, maximum: 500 }),
      ignoredStaleCount: Type.Integer({ minimum: 0, maximum: 500 }),
      assignedEvidenceRevisions: Type.Array(
        Type.Object(
          { subjectId: SubjectId, evidenceRevision: PosSeq },
          { additionalProperties: false },
        ),
        { maxItems: 500 },
      ),
      recordedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);
```

---

## 4. Boundary 3: Viewer Feeds, Snapshots, Operator Verbs and Watch Stream (`viewer.schema.json`)

```ts
export const WorkRowState = Type.Union([
  Type.Literal("queued"),
  Type.Literal("running"),
  Type.Literal("waiting"),
  Type.Literal("ready-to-merge"),
  Type.Literal("checking"),
  Type.Literal("blocked"),
  Type.Literal("stopped"),
  Type.Literal("merged"),
  Type.Literal("closed"),
]);

export const LinkedIssueSummary = Type.Object(
  {
    trackerInstanceId: SubjectId,
    namespace: SubjectId,
    issueId: SubjectId,
    issueKey: SubjectId,
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
    workflowState: Type.Optional(WorkflowState),
    epicId: Type.Optional(NullableSubjectId),
    parentIssueId: Type.Optional(NullableSubjectId),
    blockedBy: Type.Optional(Type.Array(IssueDependencyRef, { maxItems: 64 })),
    closedAtMs: Type.Optional(NullableEpochMs),
    assignee: Type.Optional(NullableString),
    labels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    linkSource: LinkSource,
  },
  { additionalProperties: false },
);

const PullIdentity = {
  forgeId: SubjectId,
  repoId: RepoSlug,
  pullId: SubjectId,
  prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
};

export const ViewerMergeTarget = Type.Object(
  {
    ...PullIdentity,
    headSha: GitSha40,
    baseSha: GitSha40,
    baseRef: BranchName,
    evidenceRevision: PosSeq,
  },
  { additionalProperties: false },
);

export const ViewerApproval = Type.Object(
  {
    target: ViewerMergeTarget,
    sourceRevision: PosSeq,
    observedAtMs: EpochMs,
    expiresAtMs: NullableEpochMs,
    coverage: ApprovalCoverage,
    forgeDecision: ForgeDecision,
    jigRequirement: Type.Union([
      Type.Literal("satisfied"),
      Type.Literal("pending"),
      Type.Literal("none"),
      Type.Literal("unknown"),
    ]),
    jigReason: Type.Union([
      Type.Literal("review-witness"),
      Type.Literal("author"),
      Type.Literal("both"),
      Type.Literal("none"),
      Type.Literal("unknown"),
    ]),
    humanHeadApproval: Type.Union([
      Type.Literal("present"),
      Type.Literal("missing"),
      Type.Literal("unknown"),
    ]),
    blockersComplete: Type.Boolean(),
    approvalWait: Type.Union([
      Type.Literal("only-blocker"),
      Type.Literal("concurrent"),
      Type.Literal("none"),
      Type.Literal("unknown"),
    ]),
  },
  { additionalProperties: false },
);

export const LinkedPullSummary = Type.Object(
  {
    forgeId: SubjectId,
    repoId: RepoSlug,
    pullId: SubjectId,
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
    state: Type.Union([
      Type.Literal("draft"),
      Type.Literal("open"),
      Type.Literal("merged"),
      Type.Literal("closed"),
    ]),
    isDraft: Type.Optional(Type.Boolean()),
    author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    mergeTarget: Type.Optional(ViewerMergeTarget),
    approval: Type.Optional(ViewerApproval),
    requestedReviewers: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
    ),
    ciStatus: Type.Optional(
      Type.Union([
        Type.Literal("queued"),
        Type.Literal("running"),
        Type.Literal("passed"),
        Type.Literal("failed"),
        Type.Literal("cancelled"),
        Type.Literal("unknown"),
      ]),
    ),
    mergeableState: Type.Optional(
      Type.Union([
        Type.Literal("clean"),
        Type.Literal("dirty"),
        Type.Literal("blocked"),
        Type.Literal("behind"),
        Type.Literal("unknown"),
      ]),
    ),
    commentCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    unresolvedThreadCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    additions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    deletions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    changedFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    labels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    linkSource: LinkSource,
  },
  { additionalProperties: false },
);

// The retained parked-decision/v1 record has an aggregate 8192-byte limit.
const FramingText = Type.String({ minLength: 1, maxLength: 8192 });
const FramingId = Type.String({ minLength: 1, maxLength: 8, pattern: "^[A-Za-z0-9]+$" });
const FramingOption = Type.Object(
  {
    id: FramingId,
    name: FramingText,
    summary: FramingText,
    pay: Type.Array(FramingText, { minItems: 1, maxItems: 8192 }),
    tag: Type.Optional(FramingText),
    keep: Type.Optional(Type.Array(FramingText, { maxItems: 8192 })),
    rightWhen: Type.Optional(FramingText),
    obligation: Type.Optional(FramingText),
    next: Type.Optional(Type.Union([Type.Literal("pass"), Type.Literal("hold"), Type.Literal("person")])),
    reversible: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

export const ViewerDecision = Type.Object(
  {
    occurrenceId: SubjectId,
    questionDigest: Sha256Digest,
    receiver: Type.String({ minLength: 1, maxLength: 512 }),
    destination: Type.Union([
      Type.Object({ kind: Type.Literal("pull"), ...PullIdentity }, { additionalProperties: false }),
      Type.Object({ kind: Type.Literal("issue"), issueRef: IssueDependencyRef }, { additionalProperties: false }),
    ]),
    key: IdToken,
    framingDigest: Type.String({ minLength: 12, maxLength: 12, pattern: "^[a-f0-9]{12}$" }),
    framing: Type.Object(
      {
        schema: Type.Literal("parked-decision/v1"),
        class: FramingText,
        call: Type.Object(
          {
            id: FramingId,
            question: FramingText,
            options: Type.Array(FramingOption, { minItems: 2, maxItems: 8192 }),
            recommended: FramingId,
            why: FramingText,
          },
          { additionalProperties: false },
        ),
        steps: Type.Array(FramingText, { maxItems: 8192 }),
        alreadyDone: FramingText,
        facts: Type.Optional(Type.Array(
          Type.Object({ text: FramingText, source: FramingText }, { additionalProperties: false }),
          { maxItems: 8192 },
        )),
        interplay: Type.Optional(Type.Array(
          Type.Object({ from: FramingText, to: FramingText, text: FramingText }, { additionalProperties: false }),
          { maxItems: 8192 },
        )),
        sheet: Type.Optional(FramingText),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

export const ViewerRowUpdate = Type.Object(
  {
    workId: SubjectId,
    repoId: RepoSlug,
    hostId: Type.Optional(Type.Union([Hex128, Type.Null()])),
    prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99_999_999 })),
    issueKey: Type.Optional(SubjectId),
    issueRef: Type.Optional(IssueDependencyRef),
    mergeTarget: Type.Optional(ViewerMergeTarget),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
    state: WorkRowState,
    evidenceRevision: PosSeq,
    updatedAtMs: EpochMs,
    priority: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()])),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    checking: Type.Optional(Type.Boolean()),
    readinessExpiresAtMs: Type.Optional(NullableEpochMs),
    mergeCommand: Type.Optional(
      Type.Union([Type.String({ minLength: 1, maxLength: 512 }), Type.Null()]),
    ),
    epicId: Type.Optional(NullableSubjectId),
    parentIssueId: Type.Optional(NullableSubjectId),
    blockedBy: Type.Optional(Type.Array(IssueDependencyRef, { maxItems: 64 })),
    workflowState: Type.Optional(WorkflowState),
    closedAtMs: Type.Optional(NullableEpochMs),
    assignee: Type.Optional(NullableString),
    author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    approval: Type.Optional(ViewerApproval),
    requestedReviewers: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 64 }),
    ),
    isDraft: Type.Optional(Type.Boolean()),
    issueLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    pullLabels: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
    ),
    commentCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    unresolvedThreadCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    mergeableState: Type.Optional(
      Type.Union([
        Type.Literal("clean"),
        Type.Literal("dirty"),
        Type.Literal("blocked"),
        Type.Literal("behind"),
        Type.Literal("unknown"),
      ]),
    ),
    ciStatus: Type.Optional(
      Type.Union([
        Type.Literal("queued"),
        Type.Literal("running"),
        Type.Literal("passed"),
        Type.Literal("failed"),
        Type.Literal("cancelled"),
        Type.Literal("unknown"),
      ]),
    ),
    additions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    deletions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000_000 })),
    changedFiles: Type.Optional(Type.Integer({ minimum: 0, maximum: 100_000 })),
    driveState: Type.Optional(DriveState),
    blockerKinds: Type.Optional(Type.Array(BlockerKind, { maxItems: 16 })),
    mergeReadiness: Type.Optional(MergeReadiness),
    linkedIssues: Type.Optional(Type.Array(LinkedIssueSummary, { maxItems: 64 })),
    linkedPulls: Type.Optional(Type.Array(LinkedPullSummary, { maxItems: 64 })),
  },
  { additionalProperties: false },
);

export const ViewerInboxItem = Type.Object(
  {
    inboxId: SubjectId,
    workId: SubjectId,
    repoId: RepoSlug,
    occurrenceId: Type.Optional(SubjectId),
    questionDigest: Type.Optional(Sha256Digest),
    decision: Type.Optional(ViewerDecision),
    category: Type.Union([
      Type.Literal("needs-decision"),
      Type.Literal("escalated-effect"),
      Type.Literal("review-ready"),
      Type.Literal("merge-ready"),
      Type.Literal("budget-exhausted"),
    ]),
    summary: Type.String({ minLength: 1, maxLength: 256 }),
    createdAtMs: EpochMs,
  },
  { additionalProperties: false },
);

export const HostAccountWall = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    state: Type.Union([
      Type.Literal("ok"),
      Type.Literal("approaching"),
      Type.Literal("exhausted"),
    ]),
    resetsAtMs: NullableEpochMs,
  },
  { additionalProperties: false },
);

export const HostCircuitBreakerState = Type.Object(
  {
    dependency: SubjectId,
    state: Type.Union([
      Type.Literal("closed"),
      Type.Literal("half-open"),
      Type.Literal("open"),
    ]),
    opensUntilAtMs: Type.Optional(NullableEpochMs),
  },
  { additionalProperties: false },
);

export const HostMetrics24h = Type.Object(
  {
    completedAttempts: NonNegSeq,
    failedAttempts: NonNegSeq,
    abortedAttempts: NonNegSeq,
    medianAttemptDurationMs: DurationMs,
    slotUtilizationPct: Type.Number({ minimum: 0, maximum: 100 }),
    tokenSummary: Type.Optional(
      Type.Object(
        {
          inputTokens: NonNegSeq,
          outputTokens: NonNegSeq,
          cacheReadTokens: Type.Optional(NonNegSeq),
          cacheWriteTokens: Type.Optional(NonNegSeq),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export const SharedHostCapacityEntry = Type.Object(
  {
    hostId: Hex128,
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
    hostKind: Type.Literal("shared"),
    ownership: Type.Union([Type.Literal("team"), Type.Literal("fleet")]),
    ownerPrincipalId: Type.Null(),
    status: Type.Union([
      Type.Literal("online"),
      Type.Literal("degraded"),
      Type.Literal("draining"),
      Type.Literal("offline"),
      Type.Literal("quarantined"),
      Type.Literal("revoked"),
    ]),
    lastSeenAtMs: EpochMs,
    incarnation: IdToken,
    packageSetStatus: Type.Union([
      Type.Literal("compatible"),
      Type.Literal("mismatch"),
    ]),
    ownerLeaseRepos: Type.Array(RepoSlug, { maxItems: 200 }),
    totalSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    usedSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    availableSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    activeAttemptCount: Type.Integer({ minimum: 0, maximum: 200 }),
    accountWalls: Type.Array(HostAccountWall, { maxItems: 32 }),
    circuitBreakerStates: Type.Array(HostCircuitBreakerState, { maxItems: 32 }),
    unresolvedEffectCount: Type.Integer({ minimum: 0, maximum: 1000 }),
    metrics24h: Type.Optional(Type.Union([HostMetrics24h, Type.Null()])),
  },
  { additionalProperties: false },
);

export const PersonalHostCapacityEntry = Type.Object(
  {
    hostId: Hex128,
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
    hostKind: Type.Literal("personal"),
    ownership: Type.Union([
      Type.Literal("mine"),
      Type.Literal("team"),
      Type.Literal("fleet"),
      Type.Literal("peer"),
    ]),
    ownerPrincipalId: Type.Optional(NullableSubjectId),
    status: Type.Union([
      Type.Literal("online"),
      Type.Literal("degraded"),
      Type.Literal("draining"),
      Type.Literal("offline"),
      Type.Literal("quarantined"),
      Type.Literal("revoked"),
    ]),
    lastSeenAtMs: EpochMs,
    incarnation: IdToken,
    packageSetStatus: Type.Union([
      Type.Literal("compatible"),
      Type.Literal("mismatch"),
    ]),
    ownerLeaseRepos: Type.Array(RepoSlug, { maxItems: 200 }),
    totalSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    usedSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    availableSlots: Type.Integer({ minimum: 0, maximum: 200 }),
    activeAttemptCount: Type.Integer({ minimum: 0, maximum: 200 }),
    accountWalls: Type.Array(HostAccountWall, { maxItems: 32 }),
    circuitBreakerStates: Type.Array(HostCircuitBreakerState, { maxItems: 32 }),
    unresolvedEffectCount: Type.Integer({ minimum: 0, maximum: 1000 }),
    metrics24h: Type.Optional(Type.Union([HostMetrics24h, Type.Null()])),
  },
  { additionalProperties: false },
);

export const HostCapacityEntry = Type.Union([
  SharedHostCapacityEntry,
  PersonalHostCapacityEntry,
]);

export const HostCapacityRequest = RequestEnvelope(
  "host.capacity",
  Type.Object(
    {
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      pageCursor: Type.Optional(CursorToken),
    },
    { additionalProperties: false },
  ),
);

export const HostCapacityReply = ReplyEnvelope(
  "host.capacity",
  Type.Object(
    {
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      serverTimeMs: EpochMs,
      items: Type.Array(HostCapacityEntry, { maxItems: 200 }),
      page: PageInfo,
    },
    { additionalProperties: false },
  ),
);

export const ViewerHealthSummary = Type.Object(
  {
    quarantineActive: Type.Boolean(),
    activeHosts: Type.Integer({ minimum: 0, maximum: 10_000 }),
    hubCircuitBreakers: Type.Optional(HubCircuitBreakers),
    degradedSources: Type.Array(SubjectId, { maxItems: 64 }),
    escalatedEffects: Type.Integer({ minimum: 0, maximum: 10_000 }),
    hosts: Type.Optional(Type.Array(HostCapacityEntry, { maxItems: 200 })),
  },
  { additionalProperties: false },
);

export const ScopeInvalidationReason = Type.Union([
  Type.Literal("scope-changed"),
  Type.Literal("grant-narrowed"),
  Type.Literal("cursor-expired"),
]);

export const ScopeInvalidation = Type.Object(
  {
    reason: ScopeInvalidationReason,
    removedRepositories: Type.Optional(Type.Array(RepoSlug, { maxItems: 500 })),
    removedHostIds: Type.Optional(Type.Array(Hex128, { maxItems: 500 })),
  },
  { additionalProperties: false },
);

export const ViewerHelloRequest = RequestEnvelope(
  "viewer.hello",
  Type.Object(
    {
      clientKind: Type.Union([
        Type.Literal("browser"),
        Type.Literal("cli"),
        Type.Literal("mcp"),
      ]),
      protocolVersions: Type.Array(PosSeq, { minItems: 1, maxItems: 16 }),
      packageDigest: Type.Optional(Sha256Digest),
    },
    { additionalProperties: false },
  ),
);

export const ViewerHelloReply = ReplyEnvelope(
  "viewer.hello",
  Type.Object(
    {
      instanceId: IdToken,
      principalId: SubjectId,
      principalKind: Type.Union([Type.Literal("human"), Type.Literal("service")]),
      fleetScope: Type.Union([
        Type.Literal("none"),
        Type.Literal("owned"),
        Type.Literal("team-scoped"),
        Type.Literal("all"),
      ]),
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      capabilities: Type.Array(ViewerCapability, { minItems: 1, maxItems: 8 }),
      manifestDigest: Type.Optional(Sha256Digest),
      serverTimeMs: EpochMs,
      csrfToken: Type.Optional(Base64UrlToken),
    },
    { additionalProperties: false },
  ),
);

export const ViewerSnapshotRequest = RequestEnvelope(
  "viewer.snapshot",
  Type.Object(
    {
      views: Type.Array(
        Type.Union([
          Type.Literal("work"),
          Type.Literal("merge"),
          Type.Literal("inbox"),
          Type.Literal("health"),
        ]),
        { minItems: 1, maxItems: 4 },
      ),
      repoFilter: Type.Optional(RepoSlug),
      pageCursor: Type.Optional(CursorToken),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
);

export const ViewerSnapshotReply = ReplyEnvelope(
  "viewer.snapshot",
  Type.Object(
    {
      cursor: CursorToken,
      page: PageInfo,
      streamSeq: NonNegSeq,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      serverTimeMs: EpochMs,
      rows: Type.Array(ViewerRowUpdate, { maxItems: 200 }),
      inbox: Type.Array(ViewerInboxItem, { maxItems: 200 }),
      health: ViewerHealthSummary,
    },
    { additionalProperties: false },
  ),
);

export const ViewerChangesRequest = RequestEnvelope(
  "viewer.changes",
  Type.Object(
    {
      cursor: CursorToken,
      waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30_000 })),
      batchId: Type.Optional(Hex128),
      partIndex: Type.Optional(PosSeq),
    },
    { additionalProperties: false },
  ),
);

export const ViewerBatchReply = ReplyEnvelope(
  "viewer.batch",
  Type.Object(
    {
      cursor: NullableCursorToken,
      batchId: Type.Optional(Hex128),
      batchPart: Type.Optional(PosSeq),
      batchTotal: Type.Optional(PosSeq),
      streamSeq: NonNegSeq,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      serverTimeMs: EpochMs,
      reset: Type.Optional(Type.Boolean()),
      updates: Type.Array(ViewerRowUpdate, { maxItems: 200 }),
      removals: Type.Array(SubjectId, { maxItems: 200 }),
      inboxUpdates: Type.Optional(Type.Array(ViewerInboxItem, { maxItems: 200 })),
      inboxRemovals: Type.Optional(Type.Array(SubjectId, { maxItems: 200 })),
      inboxReplaced: Type.Optional(Type.Literal(true)),
      healthDelta: Type.Optional(ViewerHealthSummary),
      scopeInvalidation: Type.Optional(ScopeInvalidation),
    },
    { additionalProperties: false },
  ),
);

export const PullRefFilter = Type.Object(
  {
    repoId: Type.Optional(RepoSlug),
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  },
  { additionalProperties: false },
);

export const WorkListFilter = Type.Object(
  {
    repoIds: Type.Optional(Type.Array(RepoSlug, { minItems: 1, maxItems: 100 })),
    hostIds: Type.Optional(Type.Array(Hex128, { minItems: 1, maxItems: 20 })),
    unclaimedOnly: Type.Optional(Type.Boolean()),
    issueKeys: Type.Optional(Type.Array(SubjectId, { minItems: 1, maxItems: 100 })),
    pullRefs: Type.Optional(Type.Array(PullRefFilter, { minItems: 1, maxItems: 100 })),
    epicIds: Type.Optional(Type.Array(SubjectId, { minItems: 1, maxItems: 100 })),
    workflowStates: Type.Optional(Type.Array(WorkflowState, { minItems: 1, maxItems: 6 })),
    driveStates: Type.Optional(Type.Array(DriveState, { minItems: 1, maxItems: 8 })),
    blockerKinds: Type.Optional(Type.Array(BlockerKind, { minItems: 1, maxItems: 7 })),
    mergeReadiness: Type.Optional(Type.Array(MergeReadiness, { minItems: 1, maxItems: 3 })),
    includeRecentlyDone: Type.Optional(Type.Boolean()),
    assignees: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 50 }),
    ),
    unassigned: Type.Optional(Type.Boolean()),
    authors: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 50 }),
    ),
    requestedReviewers: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { minItems: 1, maxItems: 50 }),
    ),
    isDraft: Type.Optional(Type.Boolean()),
    issueLabels: Type.Optional(LabelFilter),
    pullLabels: Type.Optional(LabelFilter),
    titleContains: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    query: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    updatedAfterMs: Type.Optional(EpochMs),
    updatedBeforeMs: Type.Optional(EpochMs),
    closedAfterMs: Type.Optional(EpochMs),
  },
  { additionalProperties: false },
);

export const WorkListSortSpec = Type.Object(
  {
    field: Type.Union([
      Type.Literal("updatedAtMs"),
      Type.Literal("closedAtMs"),
      Type.Literal("priority"),
      Type.Literal("driveState"),
      Type.Literal("prNumber"),
      Type.Literal("workId"),
    ]),
    direction: SortDirection,
  },
  { additionalProperties: false },
);

export const WorkListRequest = RequestEnvelope(
  "work.list",
  Type.Object(
    {
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      pageCursor: Type.Optional(CursorToken),
      sort: Type.Optional(Type.Array(WorkListSortSpec, { minItems: 1, maxItems: 4 })),
      filter: Type.Optional(WorkListFilter),
    },
    { additionalProperties: false },
  ),
);

export const WorkListReply = ReplyEnvelope(
  "work.list",
  Type.Object(
    {
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      serverTimeMs: EpochMs,
      items: Type.Array(ViewerRowUpdate, { maxItems: 200 }),
      page: PageInfo,
    },
    { additionalProperties: false },
  ),
);

export const WorkShowRequest = RequestEnvelope(
  "work.show",
  Type.Object({ workId: SubjectId }, { additionalProperties: false }),
);

export const WorkShowReply = ReplyEnvelope(
  "work.show",
  Type.Object(
    {
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      scopeDigest: Sha256Digest,
      serverTimeMs: EpochMs,
      row: ViewerRowUpdate,
      approvalHistory: Type.Optional(ApprovalEvidence),
      activeAttempt: Type.Union([PosSeq, Type.Null()]),
      receiptIds: Type.Optional(Type.Array(SubjectId, { maxItems: 64 })),
      threads: Type.Optional(
        Type.Array(
          Type.Object(
            {
              threadId: SubjectId,
              threadRevision: PosSeq,
              status: Type.Union([Type.Literal("open"), Type.Literal("resolved")]),
              updatedAtMs: EpochMs,
            },
            { additionalProperties: false },
          ),
          { maxItems: 200 },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

export const FeedReceiptGetRequest = RequestEnvelope(
  "receipt.get",
  Type.Object({ workId: SubjectId, receiptId: SubjectId }, { additionalProperties: false }),
);

export const FeedReceiptGetReply = ReplyEnvelope(
  "receipt.detail",
  Type.Object(
    {
      receiptId: SubjectId,
      workId: SubjectId,
      repoId: RepoSlug,
      attempt: PosSeq,
      outcome: Type.String({ minLength: 1, maxLength: 64 }),
      summary: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
      recordedAtMs: EpochMs,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const FeedThreadGetRequest = RequestEnvelope(
  "thread.get",
  Type.Object({ workId: SubjectId, threadId: SubjectId }, { additionalProperties: false }),
);

export const FeedThreadGetReply = ReplyEnvelope(
  "thread.detail",
  Type.Object(
    {
      threadId: SubjectId,
      workId: SubjectId,
      repoId: RepoSlug,
      threadRevision: PosSeq,
      resolved: Type.Boolean(),
      summary: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const WorkRetryRequest = RequestEnvelope(
  "work.retry",
  Type.Object(
    {
      workId: SubjectId,
      expectedEvidenceRevision: PosSeq,
      idempotencyKey: SubjectId,
      reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    },
    { additionalProperties: false },
  ),
);

export const WorkHoldRequest = RequestEnvelope(
  "work.hold",
  Type.Object(
    {
      workId: SubjectId,
      expectedEvidenceRevision: PosSeq,
      idempotencyKey: SubjectId,
      reason: Type.String({ minLength: 1, maxLength: 512 }),
      holdUntilAtMs: Type.Optional(EpochMs),
    },
    { additionalProperties: false },
  ),
);

export const WorkReleaseRequest = RequestEnvelope(
  "work.release",
  Type.Object(
    {
      workId: SubjectId,
      expectedEvidenceRevision: PosSeq,
      idempotencyKey: SubjectId,
      reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    },
    { additionalProperties: false },
  ),
);

export const WorkStopRequest = RequestEnvelope(
  "work.stop",
  Type.Union([
    Type.Object(
      {
        scope: Type.Literal("stage"),
        stage: Type.Union([
          Type.Literal("pickup"),
          Type.Literal("drive"),
          Type.Literal("followup"),
          Type.Literal("steward"),
        ]),
        workId: SubjectId,
        attempt: Type.Optional(PosSeq),
        idempotencyKey: SubjectId,
        reason: Type.String({ minLength: 1, maxLength: 256 }),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        scope: Type.Union([Type.Literal("attempt"), Type.Literal("drive")]),
        workId: SubjectId,
        attempt: Type.Optional(PosSeq),
        idempotencyKey: SubjectId,
        reason: Type.String({ minLength: 1, maxLength: 256 }),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const RequestRecordedReply = ReplyEnvelope(
  "request.recorded",
  Type.Object(
    {
      requestId: SubjectId,
      requestRevision: PosSeq,
      state: Type.Union([
        Type.Literal("recorded"),
        Type.Literal("applied"),
        Type.Literal("superseded"),
        Type.Literal("rejected"),
        Type.Literal("expired"),
      ]),
      recordedAtMs: EpochMs,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const RequestShowRequest = RequestEnvelope(
  "request.show",
  Type.Object({ requestId: SubjectId }, { additionalProperties: false }),
);

export const RequestStatusReply = ReplyEnvelope(
  "request.status",
  Type.Object(
    {
      requestId: SubjectId,
      requestRevision: PosSeq,
      verb: Type.Union([
        Type.Literal("work.retry"),
        Type.Literal("work.hold"),
        Type.Literal("work.release"),
        Type.Literal("work.stop"),
      ]),
      targetId: SubjectId,
      state: Type.Union([
        Type.Literal("recorded"),
        Type.Literal("applied"),
        Type.Literal("superseded"),
        Type.Literal("rejected"),
        Type.Literal("expired"),
      ]),
      recordedAtMs: EpochMs,
      updatedAtMs: EpochMs,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const WatchRecord = Type.Union([
  RequestEnvelope(
    "watch.snapshot",
    Type.Object(
      {
        cursor: CursorToken,
        streamSeq: NonNegSeq,
        grantRevision: PosSeq,
        grantExpiresAtMs: EpochMs,
        scopeDigest: Sha256Digest,
        serverTimeMs: EpochMs,
        complete: Type.Boolean(),
        rows: Type.Array(ViewerRowUpdate, { maxItems: 500 }),
      },
      { additionalProperties: false },
    ),
  ),
  RequestEnvelope(
    "watch.batch",
    Type.Object(
      {
        cursor: NullableCursorToken,
        streamSeq: NonNegSeq,
        grantRevision: PosSeq,
        scopeDigest: Sha256Digest,
        serverTimeMs: EpochMs,
        updates: Type.Array(ViewerRowUpdate, { maxItems: 200 }),
        removals: Type.Array(SubjectId, { maxItems: 200 }),
      },
      { additionalProperties: false },
    ),
  ),
  RequestEnvelope(
    "watch.reset",
    Type.Object(
      {
        reason: ScopeInvalidationReason,
        grantRevision: PosSeq,
        scopeDigest: Sha256Digest,
        serverTimeMs: EpochMs,
      },
      { additionalProperties: false },
    ),
  ),
]);
```

---

## 5. Boundary 4: Host Feed, Resync, Claims, Leases, Results and Owner Duties (`host.schema.json`)

```ts
export const WorkOfferTarget = Type.Union([
  Type.Object(
    {
      targetKind: Type.Literal("pickup"),
      itemId: SubjectId,
      subjects: Type.Optional(Type.Array(SubjectId, { minItems: 1, maxItems: 50 })),
      baseSha: GitSha40,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      targetKind: Type.Literal("pr-branch"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      branch: BranchName,
      headSha: GitSha40,
      baseSha: GitSha40,
      failedCheckCount: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      targetKind: Type.Literal("followup"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      mergeSha: GitSha40,
      owedArms: Type.Array(SubjectId, { minItems: 1, maxItems: 16 }),
    },
    { additionalProperties: false },
  ),
]);

export const DutyNoticeTarget = Type.Object(
  {
    dutyKind: Type.Literal("notice"),
    noticeKey: SubjectId,
    occurrenceId: SubjectId,
    prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99_999_999 })),
    itemId: Type.Optional(SubjectId),
  },
  { additionalProperties: false },
);

const DutyLabelDelta = Type.Object(
  {
    add: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 }),
    remove: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 32 }),
  },
  { additionalProperties: false },
);

export const DutyLabelsTarget = Type.Union([
  Type.Object(
    {
      dutyKind: Type.Literal("labels"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      itemId: Type.Optional(SubjectId),
      labelDelta: DutyLabelDelta,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      dutyKind: Type.Literal("labels"),
      itemId: SubjectId,
      labelDelta: DutyLabelDelta,
    },
    { additionalProperties: false },
  ),
]);

export const DutyBoardTarget = Type.Object(
  {
    dutyKind: Type.Literal("board"),
    itemId: SubjectId,
    boardState: Type.String({ minLength: 1, maxLength: 64 }),
  },
  { additionalProperties: false },
);

export const DutyStewardTarget = Type.Object(
  {
    dutyKind: Type.Literal("steward"),
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  },
  { additionalProperties: false },
);

export const DutyReflectionTarget = Type.Object(
  {
    dutyKind: Type.Literal("reflection"),
    prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99_999_999 })),
    itemId: Type.Optional(SubjectId),
  },
  { additionalProperties: false },
);

export const DutyEpicAcceptTarget = Type.Object(
  { dutyKind: Type.Literal("epic-accept"), epicId: SubjectId },
  { additionalProperties: false },
);

export const DutyFollowupSettleTarget = Type.Object(
  {
    dutyKind: Type.Literal("followup-settle"),
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
    itemId: Type.Optional(SubjectId),
  },
  { additionalProperties: false },
);

export const DutyRedBaseCheckTarget = Type.Object(
  { dutyKind: Type.Literal("red-base-check"), defaultBranchSha: GitSha40 },
  { additionalProperties: false },
);

export const DutyReleaseTagTarget = Type.Object(
  {
    dutyKind: Type.Literal("release-tag"),
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
  },
  { additionalProperties: false },
);

export const DutyProgressReviewTarget = Type.Object(
  { dutyKind: Type.Literal("progress-review"), epicId: Type.Optional(SubjectId) },
  { additionalProperties: false },
);

export const DutyConflictRateRefreshTarget = Type.Object(
  { dutyKind: Type.Literal("conflict-rate-refresh") },
  { additionalProperties: false },
);

export const DutyOfferTarget = Type.Union([
  DutyNoticeTarget,
  DutyLabelsTarget,
  DutyBoardTarget,
  DutyStewardTarget,
  DutyReflectionTarget,
  DutyEpicAcceptTarget,
  DutyFollowupSettleTarget,
  DutyRedBaseCheckTarget,
  DutyReleaseTagTarget,
  DutyProgressReviewTarget,
  DutyConflictRateRefreshTarget,
]);

export const PrChangedEvent = RequestEnvelope(
  "pr.changed",
  Type.Object(
    {
      streamSeq: PosSeq,
      repo: RepoSlug,
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      workId: SubjectId,
      evidenceRevision: PosSeq,
      headSha: GitSha40,
      baseSha: GitSha40,
      mergeableState: Type.Union([
        Type.Literal("clean"),
        Type.Literal("dirty"),
        Type.Literal("blocked"),
        Type.Literal("behind"),
        Type.Literal("unknown"),
      ]),
    },
    { additionalProperties: false },
  ),
);

export const TrackerChangedEvent = RequestEnvelope(
  "tracker.changed",
  Type.Object(
    {
      streamSeq: PosSeq,
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      workId: SubjectId,
      evidenceRevision: PosSeq,
      state: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false },
  ),
);

export const WorkOfferedEvent = RequestEnvelope(
  "work.offered",
  Type.Object(
    {
      streamSeq: PosSeq,
      offerId: Hex128,
      workId: SubjectId,
      repo: RepoSlug,
      actionKind: Type.Union([
        Type.Literal("pickup"),
        Type.Literal("conflict.resolve"),
        Type.Literal("review.respond"),
        Type.Literal("ci.repair"),
        Type.Literal("followup.execute"),
      ]),
      target: WorkOfferTarget,
      evidenceRevision: PosSeq,
      evaluationGeneration: PosSeq,
      grantRevision: PosSeq,
      offerExpiresAtMs: EpochMs,
      contextBundles: Type.Optional(Type.Array(ContextBundleRef, { maxItems: 32 })),
      requiredConnectors: Type.Optional(Type.Array(ConnectorProfileId, { maxItems: 32 })),
    },
    { additionalProperties: false },
  ),
);

const dutyOfferCommonFields = {
  streamSeq: PosSeq,
  offerId: Hex128,
  workId: SubjectId,
  repo: RepoSlug,
  ownerGeneration: PosSeq,
  evidenceRevision: PosSeq,
  evaluationGeneration: PosSeq,
  grantRevision: PosSeq,
  offerExpiresAtMs: EpochMs,
  contextBundles: Type.Optional(Type.Array(ContextBundleRef, { maxItems: 32 })),
  requiredConnectors: Type.Optional(Type.Array(ConnectorProfileId, { maxItems: 32 })),
};

export const DutyOfferedEvent = RequestEnvelope(
  "duty.offered",
  Type.Union([
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("notice"), target: DutyNoticeTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("labels"), target: DutyLabelsTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("board"), target: DutyBoardTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("steward"), target: DutyStewardTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("reflection"), target: DutyReflectionTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("epic-accept"), target: DutyEpicAcceptTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("followup-settle"), target: DutyFollowupSettleTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("red-base-check"), target: DutyRedBaseCheckTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("release-tag"), target: DutyReleaseTagTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("progress-review"), target: DutyProgressReviewTarget }, { additionalProperties: false }),
    Type.Object({ ...dutyOfferCommonFields, dutyKind: Type.Literal("conflict-rate-refresh"), target: DutyConflictRateRefreshTarget }, { additionalProperties: false }),
  ]),
);

export const WorkStoppedEvent = RequestEnvelope(
  "work.stopped",
  Type.Object(
    {
      streamSeq: PosSeq,
      scope: Type.Union([
        Type.Literal("attempt"),
        Type.Literal("drive"),
        Type.Literal("stage"),
        Type.Literal("repo"),
        Type.Literal("hub"),
      ]),
      targetId: SubjectId,
      requestRevision: PosSeq,
      reason: Type.String({ minLength: 1, maxLength: 256 }),
      cancelActiveAttempt: Type.Boolean(),
      stoppedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const GrantChangedEvent = RequestEnvelope(
  "grant.changed",
  Type.Object(
    {
      streamSeq: PosSeq,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      changeKind: Type.Union([
        Type.Literal("expanded"),
        Type.Literal("narrowed"),
        Type.Literal("revoked"),
        Type.Literal("owner-changed"),
      ]),
      removedRepositories: Type.Optional(Type.Array(RepoSlug, { maxItems: 500 })),
    },
    { additionalProperties: false },
  ),
);

export const RepoDefaultBranchMovedEvent = RequestEnvelope(
  "repo.default-branch-moved",
  Type.Object(
    {
      streamSeq: PosSeq,
      repo: RepoSlug,
      defaultBranch: BranchName,
      previousSha: GitSha40,
      newSha: GitSha40,
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const HostConfigUpdatedEvent = RequestEnvelope(
  "host.config.updated",
  Type.Object(
    {
      streamSeq: PosSeq,
      configRevision: PosSeq,
      configDigest: Sha256Digest,
      updatedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const HostFeedEvent = Type.Union([
  PrChangedEvent,
  TrackerChangedEvent,
  WorkOfferedEvent,
  DutyOfferedEvent,
  WorkStoppedEvent,
  GrantChangedEvent,
  RepoDefaultBranchMovedEvent,
  HostConfigUpdatedEvent,
]);

export const HostFeedRequest = RequestEnvelope(
  "host.feed",
  Type.Object(
    {
      cursor: NullableCursorToken,
      ackedStreamSeq: Type.Optional(NonNegSeq),
      waitMs: Type.Integer({ minimum: 0, maximum: 30_000 }),
      maxEvents: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
);

export const HostBatchReply = ReplyEnvelope(
  "host.batch",
  Type.Object(
    {
      cursor: NullableCursorToken,
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
      reset: Type.Optional(Type.Boolean()),
      resetReason: Type.Optional(
        Type.Union([
          Type.Literal("cursor-expired"),
          Type.Literal("grant-narrowed"),
          Type.Literal("restore-resync"),
        ]),
      ),
      events: Type.Array(HostFeedEvent, { maxItems: 200 }),
    },
    { additionalProperties: false },
  ),
);

export const HostResyncRequest = RequestEnvelope(
  "host.resync",
  Type.Object(
    {
      pageCursor: Type.Optional(CursorToken),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
);

export const HostResyncReply = ReplyEnvelope(
  "host.resync",
  Type.Object(
    {
      grantRevision: PosSeq,
      grantExpiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
      complete: Type.Boolean(),
      page: PageInfo,
      completionCursor: NullableCursorToken,
      activeOffers: Type.Array(Type.Union([WorkOfferedEvent, DutyOfferedEvent]), {
        maxItems: 200,
      }),
      stoppedTargets: Type.Array(SubjectId, { maxItems: 200 }),
    },
    { additionalProperties: false },
  ),
);

export const HostAckRequest = RequestEnvelope(
  "host.ack",
  Type.Object({ streamSeq: PosSeq, cursor: CursorToken }, { additionalProperties: false }),
);

export const HostAckReply = ReplyEnvelope(
  "host.acked",
  Type.Object({ ackedStreamSeq: PosSeq, serverTimeMs: EpochMs }, { additionalProperties: false }),
);

export const AccountWallSample = Type.Object(
  {
    provider: Type.String({ minLength: 1, maxLength: 64 }),
    state: Type.Union([
      Type.Literal("ok"),
      Type.Literal("approaching"),
      Type.Literal("exhausted"),
    ]),
    resetsAtMs: NullableEpochMs,
  },
  { additionalProperties: false },
);

/** An offer that no runner of the host takes now, and why. */
export const UnplacedWorkSample = Type.Object(
  {
    workId: SubjectId,
    reason: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const HostStatusRequest = RequestEnvelope(
  "host.status",
  Type.Object(
    {
      hostSampleSeq: PosSeq,
      sampledAtMs: EpochMs,
      availableSlots: Type.Integer({ minimum: 0, maximum: 200 }),
      totalSlots: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
      hostKind: Type.Optional(Type.Union([Type.Literal("personal"), Type.Literal("shared")])),
      activeAttempts: Type.Integer({ minimum: 0, maximum: 200 }),
      degraded: Type.Boolean(),
      accountWalls: Type.Optional(Type.Array(AccountWallSample, { maxItems: 32 })),
      runnerToolHolds: Type.Optional(
        Type.Array(
          Type.Object(
            {
              scope: Type.Enum(["selected", "installation"], { type: "string" }),
              name: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
              retryAtMs: EpochMs,
            },
            { additionalProperties: false },
          ),
          { maxItems: 32 },
        ),
      ),
      unplacedWork: Type.Optional(Type.Array(UnplacedWorkSample, { maxItems: 32 })),
      appliedConfigRevision: Type.Optional(NonNegSeq),
      rejectedConfigRevision: Type.Optional(PosSeq),
      configStatus: Type.Optional(
        Type.Union([
          Type.Literal("none"),
          Type.Literal("applied"),
          Type.Literal("rejected"),
        ]),
      ),
      configErrorCode: Type.Optional(
        Type.String({
          minLength: 2,
          maxLength: 64,
          pattern: "^[a-z][a-z0-9-]{1,63}$",
        }),
      ),
    },
    { additionalProperties: false },
  ),
);

export const HostStatusReply = ReplyEnvelope(
  "host.status.recorded",
  Type.Object({ acceptedSampleSeq: PosSeq, serverTimeMs: EpochMs }, { additionalProperties: false }),
);

export const HostHeldStateRequest = RequestEnvelope(
  "host.held-state",
  Type.Object(
    {
      includePriorIncarnations: Type.Optional(Type.Boolean()),
      pageCursor: Type.Optional(CursorToken),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
    },
    { additionalProperties: false },
  ),
);

export const HostHeldStateReply = ReplyEnvelope(
  "host.held-state",
  Type.Object(
    {
      hostId: Hex128,
      activeIncarnation: IdToken,
      serverTimeMs: EpochMs,
      complete: Type.Boolean(),
      page: PageInfo,
      activeLeases: Type.Array(
        Type.Object(
          {
            leaseId: Hex128,
            workId: SubjectId,
            attempt: PosSeq,
            incarnation: IdToken,
            leaseExpiresAtMs: EpochMs,
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
      ownerLeases: Type.Array(
        Type.Object(
          {
            ownerLeaseId: Hex128,
            repo: RepoSlug,
            ownerGeneration: PosSeq,
            incarnation: IdToken,
            leaseExpiresAtMs: EpochMs,
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
      pendingReservations: Type.Array(
        Type.Object(
          {
            reservationId: Hex128,
            workId: SubjectId,
            attempt: PosSeq,
            effectKind: EffectKind,
            target: EffectTarget,
            incarnation: IdToken,
            expiresAtMs: EpochMs,
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
      uncertainEffects: Type.Array(
        Type.Object(
          {
            reservationId: Hex128,
            invocationId: Hex128,
            workId: SubjectId,
            attempt: PosSeq,
            effectKind: EffectKind,
            target: EffectTarget,
            incarnation: IdToken,
            state: Type.Union([
              Type.Literal("possibly-started"),
              Type.Literal("running"),
              Type.Literal("possibly-sent"),
              Type.Literal("escalated"),
            ]),
            admittedAtMs: EpochMs,
          },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
);

export const WorkClaimRequest = RequestEnvelope(
  "work.claim",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      offerId: Hex128,
      workId: SubjectId,
      expectedEvidenceRevision: PosSeq,
      evaluationGeneration: PosSeq,
      grantRevision: PosSeq,
      ownerLeaseId: Type.Optional(Hex128),
      ownerGeneration: Type.Optional(PosSeq),
    },
    { additionalProperties: false },
  ),
);

export const WorkGrantedReply = ReplyEnvelope(
  "work.granted",
  Type.Object(
    {
      instanceId: IdToken,
      hostId: Hex128,
      incarnation: IdToken,
      authorityGeneration: PosSeq,
      workId: SubjectId,
      attempt: PosSeq,
      leaseId: Hex128,
      leaseExpiresAtMs: EpochMs,
      evidenceRevision: PosSeq,
      evaluationGeneration: PosSeq,
      grantRevision: PosSeq,
      target: Type.Union([WorkOfferTarget, DutyOfferTarget]),
      serverTimeMs: EpochMs,
      replayed: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
);

export const WorkDeclineRequest = RequestEnvelope(
  "work.decline",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      offerId: Hex128,
      workId: SubjectId,
      toolRetryInMs: Type.Optional(DurationMs),
      reason: Type.Union([
        Type.Literal("no-capacity"),
        Type.Literal("account-wall"),
        Type.Literal("workspace-unavailable"),
        Type.Literal("tool-mismatch"),
        Type.Literal("policy-refused"),
        Type.Literal("draining"),
        Type.Literal("bundle-unavailable"),
        Type.Literal("connector-unapproved"),
      ]),
    },
    { additionalProperties: false },
  ),
);

export const WorkDeclineReply = ReplyEnvelope(
  "work.declined",
  Type.Object({ offerId: Hex128, recordedAtMs: EpochMs }, { additionalProperties: false }),
);

export const LeaseRenewRequest = RequestEnvelope(
  "lease.renew",
  Type.Object(
    {
      leases: Type.Array(
        Type.Object(
          { leaseId: Hex128, workId: SubjectId, attempt: PosSeq },
          { additionalProperties: false },
        ),
        { minItems: 0, maxItems: 200 },
      ),
      ownerLeases: Type.Optional(
        Type.Array(
          Type.Object(
            { ownerLeaseId: Hex128, repo: RepoSlug, ownerGeneration: PosSeq },
            { additionalProperties: false },
          ),
          { minItems: 0, maxItems: 200 },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

export const LeaseRenewReply = ReplyEnvelope(
  "lease.renewed",
  Type.Object(
    {
      serverTimeMs: EpochMs,
      results: Type.Array(
        Type.Object(
          {
            leaseId: Hex128,
            status: Type.Union([
              Type.Literal("renewed"),
              Type.Literal("lease-lost"),
              Type.Literal("lease-expired"),
              Type.Literal("work-stopped"),
              Type.Literal("grant-stale"),
              Type.Literal("incarnation-fenced"),
              Type.Literal("attempt-closed"),
              Type.Literal("quarantine-active"),
            ]),
            leaseExpiresAtMs: Type.Optional(EpochMs),
            stopReason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
          },
          { additionalProperties: false },
        ),
        { minItems: 0, maxItems: 200 },
      ),
      ownerResults: Type.Optional(
        Type.Array(
          Type.Object(
            {
              ownerLeaseId: Hex128,
              status: Type.Union([
                Type.Literal("renewed"),
                Type.Literal("lease-lost"),
                Type.Literal("lease-expired"),
                Type.Literal("owner-ineligible"),
                Type.Literal("grant-stale"),
                Type.Literal("incarnation-fenced"),
                Type.Literal("quarantine-active"),
              ]),
              leaseExpiresAtMs: Type.Optional(EpochMs),
            },
            { additionalProperties: false },
          ),
          { minItems: 0, maxItems: 200 },
        ),
      ),
    },
    { additionalProperties: false },
  ),
);

export const LeaseReleaseRequest = RequestEnvelope(
  "lease.release",
  Type.Union([
    Type.Object(
      {
        idempotencyKey: SubjectId,
        leaseId: Hex128,
        workId: SubjectId,
        attempt: PosSeq,
        reason: Type.Union([
          Type.Literal("completed"),
          Type.Literal("superseded"),
          Type.Literal("stopped"),
          Type.Literal("host-shutdown"),
          Type.Literal("refused-before-launch"),
          Type.Literal("runner-budget-exhausted"),
          Type.Literal("runner-tool-unavailable"),
        ]),
        retryAtMs: Type.Optional(EpochMs),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        ownerLeaseId: Hex128,
        repo: RepoSlug,
        ownerGeneration: PosSeq,
        reason: Type.Union([
          Type.Literal("host-shutdown"),
          Type.Literal("draining"),
          Type.Literal("handover"),
        ]),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const LeaseReleaseReply = ReplyEnvelope(
  "lease.released",
  Type.Union([
    Type.Object(
      {
        leaseId: Hex128,
        releasedAtMs: EpochMs,
        exclusivityStillHeld: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        ownerLeaseId: Hex128,
        releasedAtMs: EpochMs,
        exclusivityStillHeld: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const ProviderCharge = Type.Object({
  provider: SubjectId, accountId: SubjectId, chargeId: SubjectId, revision: PosSeq,
  amountMicros: NonNegSeq, occurredAtMs: EpochMs,
  currency: Type.String({ minLength: 3, maxLength: 3, pattern: "^[A-Z]{3}$" }),
}, { additionalProperties: false });
export const VerificationReceipt = Type.Object({
  checkId: SubjectId, definitionDigest: Sha256Digest, baseSha: GitSha40, headSha: GitSha40,
  treeDigest: Sha256Digest, policyDigest: Sha256Digest, attempt: PosSeq, revision: PosSeq,
  outcome: Type.Union([
    Type.Literal("passed"), Type.Literal("failed"), Type.Literal("partial"),
    Type.Literal("skipped"), Type.Literal("cancelled"), Type.Literal("unknown"),
  ]),
  artifactDigest: Type.Optional(Sha256Digest), observedAtMs: EpochMs,
}, { additionalProperties: false });
export const RunEvidence = Type.Object({
  runId: SubjectId, parentRunId: Type.Optional(SubjectId), stage: SubjectId,
  coverage: EvidenceCoverage, includesChildren: Type.Boolean(),
  billingClass: Type.Union([
    Type.Literal("metered"), Type.Literal("subscription"), Type.Literal("estimate"), Type.Literal("unknown"),
  ]),
  priceRevision: Type.Optional(SubjectId),
  charges: Type.Optional(Type.Array(ProviderCharge, { minItems: 1, maxItems: 64 })),
  verification: Type.Optional(Type.Array(VerificationReceipt, { minItems: 1, maxItems: 64 })),
}, { additionalProperties: false });

const workResultCommonFields = {
  idempotencyKey: SubjectId,
  workId: SubjectId,
  attempt: PosSeq,
  leaseId: Hex128,
  evidenceRevision: PosSeq,
  patchDigest: Type.Optional(Sha256Digest),
  artifactDigests: Type.Optional(
    Type.Array(
      Type.Object(
        {
          artifactId: IdToken,
          kind: ArtifactKind,
          digest: Sha256Digest,
          sizeBytes: Type.Integer({ minimum: 0, maximum: 67_108_864 }),
        },
        { additionalProperties: false },
      ),
      { maxItems: 32 },
    ),
  ),
  executionMeta: Type.Optional(
    Type.Object(
      {
        procedure: SubjectId,
        model: Type.String({ minLength: 1, maxLength: 128 }),
        effort: Type.Optional(
          Type.Union([
            Type.Literal("low"),
            Type.Literal("medium"),
            Type.Literal("high"),
            Type.Literal("max"),
          ]),
        ),
        exitCode: Type.Integer({ minimum: 0, maximum: 255 }),
        durationMs: DurationMs,
        appliedContextBundles: Type.Optional(
          Type.Array(AppliedContextBundle, { maxItems: 32 }),
        ),
        approvedConnectorIds: Type.Optional(
          Type.Array(ConnectorProfileId, { maxItems: 32 }),
        ),
      },
      { additionalProperties: false },
    ),
  ),
  runEvidence: Type.Optional(RunEvidence),
  usage: Type.Optional(UsageMetrics),
  actorAttribution: Type.Optional(ActorAttribution),
  learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
  summary: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  completedAtMs: EpochMs,
};

export const WorkResultRequest = RequestEnvelope(
  "work.result",
  Type.Union([
    Type.Object(
      {
        ...workResultCommonFields,
        resultKind: Type.Literal("proposal"),
        outcome: Type.Literal("proposed"),
        unrelatedChecks: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
            maxItems: 64,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        ...workResultCommonFields,
        resultKind: Type.Literal("terminal"),
        outcome: Type.Union([
          Type.Literal("completed"),
          Type.Literal("refused"),
          Type.Literal("failed"),
          Type.Literal("aborted"),
        ]),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const WorkResultReply = ReplyEnvelope(
  "work.result.recorded",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      resultKind: Type.Union([Type.Literal("proposal"), Type.Literal("terminal")]),
      attemptClosed: Type.Boolean(),
      recordedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const WorldReadRequest = RequestEnvelope(
  "world.read",
  Type.Object(
    {
      workId: SubjectId,
      reviewContinuation: Type.Optional(ReviewPage),
      include: Type.Array(
        Type.Union([
          Type.Literal("pr"),
          Type.Literal("tracker"),
          Type.Literal("ci"),
          Type.Literal("threads"),
          Type.Literal("followup"),
          Type.Literal("policy"),
          Type.Literal("waivers"),
          Type.Literal("receipts"),
          Type.Literal("review"),
        ]),
        { minItems: 1, maxItems: 8 },
      ),
    },
    { additionalProperties: false },
  ),
);

export const WorldReadReply = ReplyEnvelope(
  "world.snapshot",
  Type.Object(
    {
      workId: SubjectId,
      repo: RepoSlug,
      evidenceRevision: PosSeq,
      headSha: Type.Optional(GitSha40),
      baseSha: Type.Optional(GitSha40),
      snapshotDigest: Sha256Digest,
      pr: Type.Optional(
        Type.Object(
          {
            prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
            branch: BranchName,
            headSha: GitSha40,
            baseSha: GitSha40,
            mergeSha: Type.Optional(GitSha40),
            mergeableState: Type.Union([
              Type.Literal("clean"),
              Type.Literal("dirty"),
              Type.Literal("blocked"),
              Type.Literal("behind"),
              Type.Literal("unknown"),
            ]),
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            body: Type.Optional(Type.String({ maxLength: 32_768 })),
          },
          { additionalProperties: false },
        ),
      ),
      tracker: Type.Optional(
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            state: Type.String({ minLength: 1, maxLength: 64 }),
            labels: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
            subjects: Type.Optional(Type.Array(SubjectId, { maxItems: 50 })),
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            body: Type.Optional(Type.String({ maxLength: 32_768 })),
            comments: Type.Optional(Type.Array(SourceComment, { maxItems: 50 })),
          },
          { additionalProperties: false },
        ),
      ),
      reviewPage: Type.Optional(ReviewPage),
      summaryFindings: Type.Optional(Type.Array(ReviewSummaryFinding, { minItems: 0, maxItems: 200 })),
      threads: Type.Optional(
        Type.Array(
          Type.Object(
            {
              threadId: SubjectId,
              threadRevision: PosSeq,
              path: Type.Optional(RelativePath),
              line: Type.Optional(NullableLineNumber),
              resolved: Type.Boolean(),
              comments: Type.Optional(Type.Array(SourceComment, { maxItems: 50 })),
            },
            { additionalProperties: false },
          ),
          { maxItems: 200 },
        ),
      ),
      failedChecks: Type.Optional(
        Type.Array(
          Type.Object(
            {
              provider: CiProvider,
              runId: IdToken,
              runAttempt: PosSeq,
              checkName: Type.String({ minLength: 1, maxLength: 128 }),
              logExcerpt: Type.Optional(Type.String({ maxLength: 16_384 })),
            },
            { additionalProperties: false },
          ),
          { maxItems: 64 },
        ),
      ),
      followup: Type.Optional(
        Type.Object(
          { mergeSha: GitSha40, owedArms: Type.Array(SubjectId, { minItems: 1, maxItems: 16 }) },
          { additionalProperties: false },
        ),
      ),
      policy: Type.Optional(
        Type.Object(
          { policyDigest: Sha256Digest, policyVersion: PosSeq, mergeDelegated: Type.Boolean() },
          { additionalProperties: false },
        ),
      ),
      waivers: Type.Optional(
        Type.Array(
          Type.Object(
            {
              waiverId: SubjectId,
              scope: Type.String({ minLength: 1, maxLength: 128 }),
              reason: Type.String({ minLength: 1, maxLength: 256 }),
              expiresAtMs: NullableEpochMs,
            },
            { additionalProperties: false },
          ),
          { maxItems: 64 },
        ),
      ),
      receipts: Type.Optional(
        Type.Array(
          Type.Object(
            {
              receiptId: SubjectId,
              attempt: PosSeq,
              outcome: Type.String({ minLength: 1, maxLength: 64 }),
              recordedAtMs: EpochMs,
            },
            { additionalProperties: false },
          ),
          { maxItems: 64 },
        ),
      ),
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const OwnerLeaseAcquireRequest = RequestEnvelope(
  "owner.lease.acquire",
  Type.Object(
    { idempotencyKey: SubjectId, repo: RepoSlug, grantRevision: PosSeq },
    { additionalProperties: false },
  ),
);

export const OwnerLeaseAcquireReply = ReplyEnvelope(
  "owner.lease.granted",
  Type.Object(
    {
      repo: RepoSlug,
      ownerLeaseId: Hex128,
      ownerGeneration: PosSeq,
      leaseExpiresAtMs: EpochMs,
      drainMarginMs: DurationMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const GcCandidatesRequest = RequestEnvelope(
  "gc.candidates",
  Type.Object(
    {
      repo: RepoSlug,
      maxItems: Type.Integer({ minimum: 1, maximum: 200 }),
      sinceAtMs: Type.Optional(EpochMs),
    },
    { additionalProperties: false },
  ),
);

export const GcCandidatesReply = ReplyEnvelope(
  "gc.candidates",
  Type.Object(
    {
      repo: RepoSlug,
      serverTimeMs: EpochMs,
      candidates: Type.Array(
        Type.Object(
          { workId: SubjectId, branch: BranchName, safeToPruneAfterAtMs: EpochMs },
          { additionalProperties: false },
        ),
        { maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
);
```

---

## 6. Boundary 5: Local Plugin, Harness and Worker Frames (`worker.schema.json`)

Every work order below omits `leaseId` by schema design (`additionalProperties: false`).

```ts
export const SnapshotDelivery = Type.Object(
  {
    mode: Type.Union([Type.Literal("file-ref"), Type.Literal("inline-summary")]),
    snapshotDigest: Sha256Digest,
    evidenceRevision: PosSeq,
    snapshotRef: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const ExecutionSpec = Type.Object(
  {
    workspaceRef: Type.String({ minLength: 1, maxLength: 256 }),
    outputDir: RelativePath,
    procedure: SubjectId,
    model: Type.String({ minLength: 1, maxLength: 128 }),
    effort: Type.Optional(
      Type.Union([
        Type.Literal("low"),
        Type.Literal("medium"),
        Type.Literal("high"),
        Type.Literal("max"),
      ]),
    ),
    deadlineAtMs: EpochMs,
  },
  { additionalProperties: false },
);

export const ArtifactRef = Type.Object(
  {
    artifactId: IdToken,
    kind: ArtifactKind,
    relativePath: RelativePath,
    digest: Sha256Digest,
    sizeBytes: Type.Integer({ minimum: 0, maximum: 67_108_864 }),
  },
  { additionalProperties: false },
);

export const ContextMount = Type.Object(
  {
    bundleId: IdToken,
    commitSha: GitSha40,
    mountPath: Type.String({ minLength: 1, maxLength: 256 }),
    readOnly: Type.Literal(true),
    role: ContextBundleRole,
  },
  { additionalProperties: false },
);

export const ApprovedConnector = Type.Object(
  {
    connectorId: ConnectorProfileId,
    transport: Type.Union([Type.Literal("unix-socket"), Type.Literal("loopback-http")]),
    endpointRef: Type.String({ minLength: 1, maxLength: 256 }),
    readOnly: Type.Literal(true),
  },
  { additionalProperties: false },
);

export const WorkerUsage = UsageMetrics;

const scaffoldingOrderFields = {
  contextBundles: Type.Optional(Type.Array(ContextBundleRef, { maxItems: 32 })),
  requiredConnectors: Type.Optional(Type.Array(ConnectorProfileId, { maxItems: 32 })),
  contextMounts: Type.Optional(Type.Array(ContextMount, { maxItems: 32 })),
  approvedConnectors: Type.Optional(Type.Array(ApprovedConnector, { maxItems: 32 })),
};

export const HarnessHandshakeRequest = RequestEnvelope(
  "harness.handshake",
  Type.Object(
    {
      expectedManifestDigest: Sha256Digest,
      expectedPackageDigest: Sha256Digest,
      protocolVersion: PosSeq,
      managedMode: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
);

export const HarnessHandshakeReply = ReplyEnvelope(
  "harness.handshake",
  Type.Object(
    {
      harnessDigest: Sha256Digest,
      protocolVersion: PosSeq,
      supportedWorkflows: Type.Array(
        Type.Union([
          Type.Literal("pickup"),
          Type.Literal("conflict.resolve"),
          Type.Literal("review.respond"),
          Type.Literal("ci.repair"),
          Type.Literal("followup.execute"),
          Type.Literal("owner.duty"),
        ]),
        { minItems: 1, maxItems: 16 },
      ),
      ready: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
);

export const PickupExecuteOrder = RequestEnvelope(
  "pickup.execute",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      itemId: SubjectId,
      subjects: Type.Optional(Type.Array(SubjectId, { minItems: 1, maxItems: 50 })),
      baseSha: GitSha40,
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const PickupProposedReply = ReplyEnvelope(
  "pickup.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      proposedBranch: BranchName,
      patchDigest: Sha256Digest,
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const ConflictResolveOrder = RequestEnvelope(
  "conflict.resolve",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      branch: BranchName,
      headSha: GitSha40,
      baseSha: GitSha40,
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const ConflictProposedReply = ReplyEnvelope(
  "conflict.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      expectedHeadSha: GitSha40,
      patchDigest: Sha256Digest,
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      checksPassed: Type.Boolean(),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const ReviewRespondOrder = RequestEnvelope(
  "review.respond",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      headSha: GitSha40,
      reviewPage: Type.Optional(ReviewPage),
      threadsInSnapshot: Type.Optional(Type.Boolean()),
      threads: Type.Array(
        Type.Object(
          { threadId: SubjectId, threadRevision: PosSeq },
          { additionalProperties: false },
        ),
        { minItems: 0, maxItems: 50 },
      ),
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const ReviewProposedReply = ReplyEnvelope(
  "review.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      patchDigest: Type.Optional(Sha256Digest),
      reviewPage: Type.Optional(ReviewPage),
      summaryOutcomes: Type.Optional(
        Type.Array(
          Type.Object(
            {
              ...summaryIdentity,
              disposition: Type.Union([
                Type.Literal("fixed"),
                Type.Literal("deferred"),
                Type.Literal("needs-human"),
              ]),
            },
            { additionalProperties: false },
          ),
          { minItems: 1, maxItems: 200 },
        ),
      ),
      threadOutcomes: Type.Array(
        Type.Object(
          {
            threadId: SubjectId,
            threadRevision: PosSeq,
            disposition: Type.Union([
              Type.Literal("fixed"),
              Type.Literal("replied"),
              Type.Literal("deferred"),
              Type.Literal("needs-human"),
            ]),
          },
          { additionalProperties: false },
        ),
        { minItems: 0, maxItems: 200 },
      ),
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const CiRepairOrder = RequestEnvelope(
  "ci.repair",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      branch: BranchName,
      headSha: GitSha40,
      failedChecks: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
        minItems: 1,
        maxItems: 64,
      }),
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const CiProposedReply = ReplyEnvelope(
  "ci.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      expectedHeadSha: GitSha40,
      patchDigest: Type.Optional(Sha256Digest),
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      localChecksPassed: Type.Boolean(),
      unrelatedChecks: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          maxItems: 64,
        }),
      ),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const FollowupExecuteOrder = RequestEnvelope(
  "followup.execute",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
      mergeSha: GitSha40,
      owedArms: Type.Array(SubjectId, { minItems: 1, maxItems: 16 }),
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const FollowupProposedReply = ReplyEnvelope(
  "followup.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      evidenceRevision: PosSeq,
      mergeSha: Type.Optional(GitSha40),
      settledArms: Type.Array(SubjectId, { minItems: 1, maxItems: 16 }),
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const OwnerDutyOrder = RequestEnvelope(
  "owner.duty",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      authorityGeneration: PosSeq,
      repo: RepoSlug,
      dutyKind: DutyKind,
      snapshot: SnapshotDelivery,
      execution: ExecutionSpec,
      publicationMode: Type.Literal("proposal-only"),
      ...scaffoldingOrderFields,
    },
    { additionalProperties: false },
  ),
);

export const OwnerDutyProposedReply = ReplyEnvelope(
  "owner.duty.proposed",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      dutyKind: DutyKind,
      evidenceRevision: PosSeq,
      artifacts: Type.Array(ArtifactRef, { minItems: 1, maxItems: 32 }),
      usage: WorkerUsage,
      learningSignals: Type.Optional(Type.Array(LearningSignal, { maxItems: 20 })),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
    },
    { additionalProperties: false },
  ),
);

export const WorkerRefusedReply = ReplyEnvelope(
  "worker.refused",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      code: ErrorCode,
      reason: Type.String({ minLength: 1, maxLength: 512 }),
      resetsAtMs: Type.Optional(EpochMs),
      toolUnavailable: Type.Optional(Type.Literal(true)),
      installationTool: Type.Optional(
        Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
      ),
    },
    { additionalProperties: false },
  ),
);

export const WorkerEvidenceRefreshRequest = RequestEnvelope(
  "worker.evidence.refresh",
  Type.Object(
    { workId: SubjectId, attempt: PosSeq, knownEvidenceRevision: PosSeq },
    { additionalProperties: false },
  ),
);

export const WorkerEvidenceUpdatedReply = ReplyEnvelope(
  "worker.evidence.updated",
  Type.Object(
    { workId: SubjectId, attempt: PosSeq, snapshot: SnapshotDelivery },
    { additionalProperties: false },
  ),
);

export const WorkerEvidenceSupersededReply = ReplyEnvelope(
  "worker.evidence.superseded",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      currentEvidenceRevision: PosSeq,
      reason: Type.String({ minLength: 1, maxLength: 256 }),
    },
    { additionalProperties: false },
  ),
);

export const WorkerCancelNotice = RequestEnvelope(
  "worker.cancel",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      reason: Type.Union([
        Type.Literal("work-stopped"),
        Type.Literal("lease-lost"),
        Type.Literal("lease-expired"),
        Type.Literal("quarantine-active"),
        Type.Literal("host-shutdown"),
        Type.Literal("superseded"),
        Type.Literal("deadline"),
        Type.Literal("grant-stale"),
      ]),
      cleanupDeadlineAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const ReviewReplyArtifactContent = Type.Object(
  {
    replies: Type.Array(
      Type.Object(
        {
          threadId: SubjectId,
          threadRevision: PosSeq,
          body: Type.String({ minLength: 1, maxLength: 16_384 }),
          resolve: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 200 },
    ),
  },
  { additionalProperties: false },
);

export const PrDraftArtifactContent = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 256 }),
    body: Type.String({ minLength: 1, maxLength: 65_536 }),
    draft: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const FollowupVerdictArtifactContent = Type.Object(
  {
    mergeSha: GitSha40,
    settledArms: Type.Array(
      Type.Object(
        {
          armId: SubjectId,
          status: Type.Union([
            Type.Literal("settled"),
            Type.Literal("skipped"),
            Type.Literal("blocked"),
          ]),
          evidenceDigest: Type.Optional(Sha256Digest),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 16 },
    ),
    summary: Type.String({ minLength: 1, maxLength: 4096 }),
  },
  { additionalProperties: false },
);

export const TrackerUpdateArtifactContent = Type.Object(
  {
    updates: Type.Array(
      Type.Union([
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            action: Type.Literal("assign"),
            assignee: NullableString,
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            action: Type.Literal("state-transition"),
            state: Type.String({ minLength: 1, maxLength: 64 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            action: Type.Literal("label-set"),
            labels: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            action: Type.Literal("comment"),
            comment: Type.String({ minLength: 1, maxLength: 16_384 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            sourceInstanceId: SubjectId,
            itemId: SubjectId,
            action: Type.Literal("create-followup"),
            title: Type.String({ minLength: 1, maxLength: 256 }),
            comment: Type.Optional(Type.String({ minLength: 1, maxLength: 16_384 })),
            assignee: Type.Optional(NullableString),
            labels: Type.Optional(
              Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
            ),
          },
          { additionalProperties: false },
        ),
      ]),
      { minItems: 1, maxItems: 50 },
    ),
  },
  { additionalProperties: false },
);

export const WorkerSnapshotFile = Type.Object(
  {
    snapshotId: Hex128,
    workId: SubjectId,
    repo: RepoSlug,
    evidenceRevision: PosSeq,
    authorityGeneration: PosSeq,
    observedAtMs: EpochMs,
    pr: Type.Optional(WorldReadReply.properties.payload.properties.pr),
    tracker: Type.Optional(WorldReadReply.properties.payload.properties.tracker),
    reviewPage: Type.Optional(ReviewPage),
    summaryFindings: Type.Optional(Type.Array(ReviewSummaryFinding, { minItems: 0, maxItems: 200 })),
    threads: Type.Optional(WorldReadReply.properties.payload.properties.threads),
    failedChecks: Type.Optional(WorldReadReply.properties.payload.properties.failedChecks),
    followup: Type.Optional(WorldReadReply.properties.payload.properties.followup),
    policy: Type.Optional(WorldReadReply.properties.payload.properties.policy),
  },
  { additionalProperties: false },
);
```

---

## 7. Boundary 6: Unified Effect Admission, Settlement, Escalation and Admin Resolution (`effects.schema.json`)

```ts
export const EffectKind = Type.Union([
  Type.Literal("launch"),
  Type.Literal("git.push"),
  Type.Literal("forge.write"),
  Type.Literal("tracker.write"),
  Type.Literal("pr.merge"),
]);

const reviewAssignmentFields = {
  inventoryDigest: Sha256Digest,
  count: Type.Integer({ minimum: 1, maximum: 200 }),
  total: Type.Integer({ minimum: 1, maximum: 10_000 }),
  orderId: IdToken,
  assignmentDigest: Sha256Digest,
};

// The first page names no predecessor; every later page names the settled launch before it.
export const ReviewAssignment = Type.Union([
  Type.Object(
    { ...reviewAssignmentFields, offset: Type.Literal(0), predecessorReservationId: Type.Null() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...reviewAssignmentFields,
      offset: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
      predecessorReservationId: Hex128,
    },
    { additionalProperties: false },
  ),
]);

export const ReviewPageResult = Type.Object(
  { assignmentDigest: Sha256Digest, resultDigest: Sha256Digest },
  { additionalProperties: false },
);

const launchTargetFields = {
  workflow: Type.Union([
    Type.Literal("pickup"),
    Type.Literal("conflict.resolve"),
    Type.Literal("review.respond"),
    Type.Literal("ci.repair"),
    Type.Literal("followup.execute"),
    Type.Literal("owner.duty"),
  ]),
  model: Type.String({ minLength: 1, maxLength: 128 }),
  runnerChoice: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  workspaceDigest: Sha256Digest,
  bindingAuthorityGeneration: PosSeq,
};

// Only a review.respond launch may name a review page.
export const LaunchTarget = Type.Union([
  Type.Object(launchTargetFields, { additionalProperties: false }),
  Type.Object(
    {
      ...launchTargetFields,
      workflow: Type.Literal("review.respond"),
      reviewAssignment: ReviewAssignment,
    },
    { additionalProperties: false },
  ),
]);

export const GitPushTarget = Type.Object(
  {
    repo: RepoSlug,
    branch: BranchName,
    expectedHeadSha: NullableGitSha40,
    expectedNewHeadSha: GitSha40,
    patchDigest: Sha256Digest,
    bindingAuthorityGeneration: PosSeq,
  },
  { additionalProperties: false },
);

export const ForgePrOpenTarget = Type.Object(
  {
    action: Type.Literal("pr-open"),
    repo: RepoSlug,
    baseBranch: BranchName,
    headBranch: BranchName,
    titleDigest: Sha256Digest,
    bodyDigest: Sha256Digest,
    bindingAuthorityGeneration: PosSeq,
  },
  { additionalProperties: false },
);

export const ForgePrWriteTarget = Type.Object(
  {
    action: Type.Union([
      Type.Literal("pr-ready"),
      Type.Literal("comment"),
      Type.Literal("reply-thread"),
      Type.Literal("resolve-thread"),
      Type.Literal("label-set"),
      Type.Literal("release-tag"),
    ]),
    repo: RepoSlug,
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
    bodyDigest: Sha256Digest,
    bindingAuthorityGeneration: PosSeq,
    threadId: Type.Optional(SubjectId),
    threadRevision: Type.Optional(PosSeq),
  },
  { additionalProperties: false },
);

// A re-run names the commit and the forge's run, not a pull request: a
// releasing commit has none. The Hub refuses it once runAttempt exceeds
// authorizedReruns.
export const ForgeRerunChecksTarget = Type.Object(
  {
    action: Type.Literal("rerun-checks"),
    repo: RepoSlug,
    prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99_999_999 })),
    headSha: GitSha40,
    runId: Type.String({ pattern: "^[1-9][0-9]{0,14}$", maxLength: 15 }),
    runAttempt: PosSeq,
    authorizedReruns: PosSeq,
    bodyDigest: Sha256Digest,
    bindingAuthorityGeneration: PosSeq,
  },
  { additionalProperties: false },
);

export const ForgeWriteTarget = Type.Union([
  ForgePrOpenTarget,
  ForgePrWriteTarget,
  ForgeRerunChecksTarget,
]);

export const TrackerWriteTarget = Type.Union([
  Type.Object(
    {
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      action: Type.Literal("assign"),
      assignee: NullableString,
      bodyDigest: Sha256Digest,
      bindingAuthorityGeneration: PosSeq,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      action: Type.Literal("state-transition"),
      targetState: Type.String({ minLength: 1, maxLength: 64 }),
      bodyDigest: Sha256Digest,
      bindingAuthorityGeneration: PosSeq,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      action: Type.Literal("label-set"),
      labels: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
      bodyDigest: Sha256Digest,
      bindingAuthorityGeneration: PosSeq,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      action: Type.Literal("comment"),
      bodyDigest: Sha256Digest,
      bindingAuthorityGeneration: PosSeq,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      sourceInstanceId: SubjectId,
      itemId: SubjectId,
      action: Type.Literal("create-followup"),
      titleDigest: Sha256Digest,
      bodyDigest: Sha256Digest,
      assignee: Type.Optional(NullableString),
      labels: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 }),
      ),
      bindingAuthorityGeneration: PosSeq,
    },
    { additionalProperties: false },
  ),
]);

export const PrMergeTarget = Type.Object(
  {
    repo: RepoSlug,
    prNumber: Type.Integer({ minimum: 1, maximum: 99_999_999 }),
    expectedHeadSha: GitSha40,
    baseSha: GitSha40,
    mergeMethod: Type.Union([
      Type.Literal("squash"),
      Type.Literal("merge"),
      Type.Literal("rebase"),
    ]),
    bindingAuthorityGeneration: PosSeq,
  },
  { additionalProperties: false },
);

export const EffectTarget = Type.Union([
  LaunchTarget,
  GitPushTarget,
  ForgePrOpenTarget,
  ForgePrWriteTarget,
  ForgeRerunChecksTarget,
  TrackerWriteTarget,
  PrMergeTarget,
]);

const reserveCommonFields = {
  idempotencyKey: SubjectId,
  workId: SubjectId,
  attempt: PosSeq,
  leaseId: Hex128,
  grantRevision: PosSeq,
  expectedEvidenceRevision: PosSeq,
  effectDigest: Sha256Digest,
  ownerLeaseId: Type.Optional(Hex128),
  ownerGeneration: Type.Optional(PosSeq),
};

export const EffectReserveRequest = RequestEnvelope(
  "effect.reserve",
  Type.Union([
    Type.Object(
      { ...reserveCommonFields, effectKind: Type.Literal("launch"), target: LaunchTarget },
      { additionalProperties: false },
    ),
    Type.Object(
      { ...reserveCommonFields, effectKind: Type.Literal("git.push"), target: GitPushTarget },
      { additionalProperties: false },
    ),
    Type.Object(
      { ...reserveCommonFields, effectKind: Type.Literal("forge.write"), target: ForgeWriteTarget },
      { additionalProperties: false },
    ),
    Type.Object(
      { ...reserveCommonFields, effectKind: Type.Literal("tracker.write"), target: TrackerWriteTarget },
      { additionalProperties: false },
    ),
    Type.Object(
      { ...reserveCommonFields, effectKind: Type.Literal("pr.merge"), target: PrMergeTarget },
      { additionalProperties: false },
    ),
  ]),
);

export const EffectReservedReply = ReplyEnvelope(
  "effect.reserved",
  Type.Object(
    {
      reservationId: Hex128,
      workId: SubjectId,
      attempt: PosSeq,
      effectKind: EffectKind,
      effectDigest: Sha256Digest,
      expiresAtMs: EpochMs,
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const JournalChainEntry = Type.Object(
  {
    seq: PosSeq,
    prevDigest: Sha256Digest,
    entryKind: Type.Union([
      Type.Literal("consume-pending"),
      Type.Literal("handoff-started"),
      Type.Literal("burned-unused"),
    ]),
    reservationId: Hex128,
    invocationId: Hex128,
    recordedAtMs: EpochMs,
    entryDigest: Sha256Digest,
  },
  { additionalProperties: false },
);

export const EffectConsumeRequest = RequestEnvelope(
  "effect.consume",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      leaseId: Hex128,
      grantRevision: PosSeq,
      expectedEvidenceRevision: PosSeq,
      reservationId: Hex128,
      invocationId: Hex128,
      journalTipSeq: NonNegSeq,
      journalTipDigest: Sha256Digest,
      anchorExtension: Type.Optional(
        Type.Array(JournalChainEntry, { minItems: 1, maxItems: 256 }),
      ),
      patchDigest: Type.Optional(Sha256Digest),
      ownerLeaseId: Type.Optional(Hex128),
      ownerGeneration: Type.Optional(PosSeq),
    },
    { additionalProperties: false },
  ),
);

export const EffectAdmittedReply = ReplyEnvelope(
  "effect.admitted",
  Type.Object(
    {
      instanceId: IdToken,
      reservationId: Hex128,
      invocationId: Hex128,
      effectKind: EffectKind,
      effectDigest: Sha256Digest,
      hostId: Hex128,
      incarnation: IdToken,
      authorityGeneration: PosSeq,
      grantRevision: PosSeq,
      admittedAtMs: EpochMs,
      receiptExpiresAtMs: EpochMs,
      evidenceDeadlineAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const EffectRefusedReply = ReplyEnvelope(
  "effect.refused",
  Type.Object(
    {
      workId: SubjectId,
      attempt: PosSeq,
      reservationId: Type.Optional(Hex128),
      expectedEvidenceRevision: PosSeq,
      currentEvidenceRevision: PosSeq,
      code: ErrorCode,
      currentHeadSha: Type.Optional(GitSha40),
    },
    { additionalProperties: false },
  ),
);

export const EffectAbandonRequest = RequestEnvelope(
  "effect.abandon",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      reservationId: Hex128,
      workId: SubjectId,
      attempt: PosSeq,
      reason: Type.Union([
        Type.Literal("superseded-before-consume"),
        Type.Literal("work-stopped"),
        Type.Literal("worker-failed"),
        Type.Literal("host-shutdown"),
      ]),
    },
    { additionalProperties: false },
  ),
);

export const EffectAbandonReply = ReplyEnvelope(
  "effect.abandoned",
  Type.Object({ reservationId: Hex128, abandonedAtMs: EpochMs }, { additionalProperties: false }),
);

export const EffectStatusRequest = RequestEnvelope(
  "effect.status",
  Type.Union([
    Type.Object({ reservationId: Hex128 }, { additionalProperties: false }),
    Type.Object({ idempotencyKey: SubjectId }, { additionalProperties: false }),
  ]),
);

export const EffectStatusReply = ReplyEnvelope(
  "effect.status",
  Type.Object(
    {
      reservationId: Hex128,
      invocationId: Type.Optional(Hex128),
      workId: SubjectId,
      attempt: PosSeq,
      effectKind: EffectKind,
      state: Type.Union([
        Type.Literal("reserved"),
        Type.Literal("abandoned"),
        Type.Literal("possibly-started"),
        Type.Literal("running"),
        Type.Literal("settled"),
        Type.Literal("possibly-sent"),
        Type.Literal("confirmed-applied"),
        Type.Literal("definite-refusal"),
        Type.Literal("confirmed-absent"),
        Type.Literal("escalated"),
        Type.Literal("operator-resolved"),
      ]),
      exclusivityHeld: Type.Boolean(),
      admittedAtMs: Type.Optional(EpochMs),
      evidenceDeadlineAtMs: Type.Optional(EpochMs),
      hubFenceDigest: Type.Optional(Sha256Digest),
      hubFenceVerifiedAtMs: Type.Optional(EpochMs),
      lastJournalCheckpointSeq: Type.Optional(NonNegSeq),
      lastAnchoredJournalSeq: Type.Optional(NonNegSeq),
      lastAnchoredTipDigest: Type.Optional(Sha256Digest),
      serverTimeMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const AppliedProof = Type.Union([
  Type.Object(
    { kind: Type.Literal("git-push-applied"), observedCommitSha: GitSha40, observedAtMs: EpochMs },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("forge-write-applied"),
      forgeRecordId: SubjectId,
      pullRequest: Type.Optional(
        Type.Object(
          { repo: RepoSlug, baseBranch: BranchName, headBranch: BranchName, headCommitSha: GitSha40 },
          { additionalProperties: false },
        ),
      ),
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("tracker-write-applied"), trackerRevision: PosSeq, observedAtMs: EpochMs },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("pr-merge-applied"),
      mergeCommitSha: GitSha40,
      mergedHeadSha: GitSha40,
      observedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal("launch-started"), workerRunId: IdToken, startedAtMs: EpochMs },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal("launch-exited"),
      workerRunId: IdToken,
      exitCode: Type.Integer({ minimum: 0, maximum: 255 }),
      zeroLiveProcesses: Type.Literal(true),
      exitedAtMs: EpochMs,
      reviewPageResult: Type.Optional(ReviewPageResult),
    },
    { additionalProperties: false },
  ),
]);

export const RefusalProof = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("git-lease-rejected"),
      Type.Literal("forge-http-rejected"),
      Type.Literal("tracker-http-rejected"),
      Type.Literal("launch-spawn-failed"),
    ]),
    httpStatus: Type.Optional(Type.Integer({ minimum: 400, maximum: 499 })),
    observedHeadSha: Type.Optional(GitSha40),
    refusedAtMs: EpochMs,
    reason: Type.String({ minLength: 1, maxLength: 256 }),
  },
  { additionalProperties: false },
);

export const LocalBurnAttestation = Type.Object(
  {
    kind: Type.Literal("local-burn-attestation"),
    instanceId: IdToken,
    hostId: Hex128,
    incarnation: IdToken,
    reservationId: Hex128,
    invocationId: Hex128,
    baseAnchorSeq: NonNegSeq,
    baseAnchorDigest: Sha256Digest,
    anchoredTipSeq: NonNegSeq,
    anchoredTipDigest: Sha256Digest,
    journalSeq: PosSeq,
    journalPrevDigest: Sha256Digest,
    checkpointKind: Type.Union([
      Type.Literal("hub-highwater"),
      Type.Literal("os-monotonic-counter"),
    ]),
    checkpointSeq: NonNegSeq,
    checkpointTipDigest: Sha256Digest,
    chainProof: Type.Array(JournalChainEntry, { minItems: 1, maxItems: 256 }),
    burnedAtMs: EpochMs,
    signature: Base64UrlToken,
  },
  { additionalProperties: false },
);

export const RuntimeFenceProof = Type.Object(
  {
    kind: Type.Literal("runtime-fence"),
    previousIncarnation: IdToken,
    currentIncarnation: IdToken,
    workerRunId: IdToken,
    runtimeHandleId: SubjectId,
    fenceKind: Type.Union([
      Type.Literal("cgroup-exited"),
      Type.Literal("job-object-closed"),
      Type.Literal("process-group-terminated"),
    ]),
    observedProcesses: Type.Integer({ minimum: 0, maximum: 0 }),
    terminalExitObservedAtMs: EpochMs,
    checkedAtMs: EpochMs,
  },
  { additionalProperties: false },
);

export const DestinationFencedProof = Type.Object(
  {
    kind: Type.Literal("destination-fenced-guarantee"),
    fenceKind: Type.Union([
      Type.Literal("destination-token-revoked"),
      Type.Literal("pr-closed-before-push"),
      Type.Literal("branch-deleted-and-protected"),
    ]),
    hubVerifiedAtMs: EpochMs,
    hubVerificationDigest: Sha256Digest,
  },
  { additionalProperties: false },
);

export const EffectReconcileRequest = RequestEnvelope(
  "effect.reconcile",
  Type.Union([
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("confirmed-applied"),
        appliedProof: AppliedProof,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("definite-refusal"),
        refusalProof: RefusalProof,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("confirmed-absent"),
        absenceEvidence: Type.Union([
          LocalBurnAttestation,
          RuntimeFenceProof,
          DestinationFencedProof,
        ]),
      },
      { additionalProperties: false },
    ),
  ]),
);

export const EffectReconciledReply = ReplyEnvelope(
  "effect.reconciled",
  Type.Object(
    {
      reservationId: Hex128,
      invocationId: Hex128,
      state: Type.Union([
        Type.Literal("running"),
        Type.Literal("settled"),
        Type.Literal("confirmed-applied"),
        Type.Literal("definite-refusal"),
        Type.Literal("confirmed-absent"),
      ]),
      exclusivityReleased: Type.Boolean(),
      lastAnchoredJournalSeq: Type.Optional(NonNegSeq),
      lastAnchoredTipDigest: Type.Optional(Sha256Digest),
      recordedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const EffectEscalateRequest = RequestEnvelope(
  "effect.escalate",
  Type.Object(
    {
      idempotencyKey: SubjectId,
      reservationId: Hex128,
      invocationId: Hex128,
      reason: Type.Union([
        Type.Literal("crash-after-handoff"),
        Type.Literal("ambiguous-network-timeout"),
        Type.Literal("post-merge-mismatch"),
        Type.Literal("local-journal-corrupt"),
      ]),
      observedStateSummary: Type.String({ minLength: 1, maxLength: 512 }),
      escalatedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

export const EffectEscalateReply = ReplyEnvelope(
  "effect.escalated",
  Type.Object(
    {
      reservationId: Hex128,
      invocationId: Hex128,
      inboxItemId: SubjectId,
      exclusivityHeld: Type.Literal(true),
      recordedAtMs: EpochMs,
    },
    { additionalProperties: false },
  ),
);

/** Accepted only via the Server Admin CLI (never exposed on `/v1/*`). */
export const AdminEffectResolveCommand = RequestEnvelope(
  "admin.effect.resolve",
  Type.Union([
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Hex128,
        resolution: Type.Literal("operator-resolved"),
        operatorId: SubjectId,
        decision: Type.Literal("applied"),
        appliedEvidence: Type.Object(
          {
            proofKind: Type.Union([
              Type.Literal("commit-sha"),
              Type.Literal("forge-record-id"),
              Type.Literal("tracker-revision"),
              Type.Literal("merge-sha"),
              Type.Literal("runtime-exit"),
            ]),
            targetRef: Type.String({ minLength: 1, maxLength: 256 }),
            observedAtMs: EpochMs,
          },
          { additionalProperties: false },
        ),
        externalCheckSummary: Type.String({ minLength: 1, maxLength: 512 }),
        reason: Type.String({ minLength: 1, maxLength: 512 }),
        resolvedAtMs: EpochMs,
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        idempotencyKey: SubjectId,
        reservationId: Hex128,
        invocationId: Type.Optional(Hex128),
        resolution: Type.Literal("operator-resolved"),
        operatorId: SubjectId,
        decision: Type.Literal("absent"),
        senderExclusionProof: Type.String({ minLength: 1, maxLength: 512 }),
        destinationExclusionProof: Type.String({ minLength: 1, maxLength: 512 }),
        externalCheckSummary: Type.String({ minLength: 1, maxLength: 512 }),
        reason: Type.String({ minLength: 1, maxLength: 512 }),
        resolvedAtMs: EpochMs,
      },
      { additionalProperties: false },
    ),
  ]),
);
```

---

## 8. Operation Registry Metadata (`schemas/registry.json`)

Every operation in `packages/protocol` registers one entry in the closed
operation registry keyed by `(opId, audience, direction, version)`:

```ts
export interface OperationRegistryEntry {
  readonly opId: string;
  readonly kind: string;
  readonly audience: "host" | "feed" | "auth" | "webhooks" | "local" | "outbound" | "internal";
  readonly direction:
    | "client-to-hub"
    | "hub-to-client"
    | "source-to-hub"
    | "hub-to-source"
    | "client-to-source"
    | "dispatcher-to-worker"
    | "worker-to-dispatcher"
    | "person-to-harness"
    | "admin-cli-to-hub"
    | "hub-internal"
    | "retired";
  readonly version: 1;
  readonly scope: "cutover" | "later";
  readonly idempotencyClass:
    | "read-idempotent"
    | "state-idempotent"
    | "keyed-replay"
    | "at-most-once-no-retry"
    | "local-one-use-handoff";
  readonly requestKind?: string;
  readonly requestSchemaRef?: string;
  readonly replyKind?: string;
  readonly replySchemaRef?: string;
}
```

The authoritative operation registry lives in
[schemas/registry.json](schemas/registry.json) and is mechanically checked
against `catalog.md`, the catalog sub-chapters, `verification-matrix.md`, and
the JSON Schemas by `tools/design/verify-hub-protocol.ts`.
