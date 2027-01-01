// Scope: the common definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/common.schema.json.
import { Type } from "typebox";
import { type ContractDocument, OneOf, OpaqueMap } from "../portable.ts";
import { accountBudgetDefinitions } from "./account-budgets.ts";
import { commonDecision } from "./common-decision.ts";
import { commonMerge } from "./common-merge.ts";

export const common: ContractDocument = {
  file: "common.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/common.schema.json",
  title: "Hosted Hub Protocol Common Definitions",
  definitions: {
    ...accountBudgetDefinitions,
    postgresMajor: Type.Integer({ minimum: 10, maximum: 99 }),
    testPostgres: Type.Object(
      {
        major: Type.Ref("#/$defs/postgresMajor"),
        urlEnv: Type.Array(
          Type.String({
            maxLength: 64,
            pattern: "^(?:[A-Z][A-Z0-9_]*_)?(?:DATABASE_URL|DB_URL)$",
          }),
          { minItems: 1, maxItems: 8, uniqueItems: true },
        ),
      },
      { additionalProperties: false },
    ),
    ...commonDecision,
    publicationPreview: Type.Object(
      {
        digest: Type.Ref("#/$defs/sha256Digest"),
        commit: Type.Ref("#/$defs/gitSha40"),
        title: Type.String({ minLength: 1, maxLength: 256 }),
        body: Type.String({ maxLength: 8192 }),
        files: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
          maxItems: 50,
          uniqueItems: true,
        }),
        protectedFiles: Type.Array(
          Type.String({ minLength: 1, maxLength: 512 }),
          {
            maxItems: 50,
            uniqueItems: true,
          },
        ),
        diff: Type.Optional(Type.String({ maxLength: 24576 })),
        round: Type.Optional(
          Type.Object(
            {
              prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
              headSha: Type.Ref("#/$defs/gitSha40"),
              baseSha: Type.Ref("#/$defs/gitSha40"),
              baseBranch: Type.Ref("#/$defs/branchName"),
              patchDigest: Type.Optional(Type.Ref("#/$defs/sha256Digest")),
              conflict: Type.Optional(
                Type.Object(
                  {
                    outside: Type.Array(
                      Type.String({ minLength: 1, maxLength: 512 }),
                      { maxItems: 50, uniqueItems: true },
                    ),
                    files: Type.Array(
                      Type.Object(
                        {
                          path: Type.String({ minLength: 1, maxLength: 512 }),
                          side: Type.Optional(
                            Type.Enum(["base", "branch"], { type: "string" }),
                          ),
                        },
                        { additionalProperties: false },
                      ),
                      { maxItems: 50 },
                    ),
                  },
                  { additionalProperties: false },
                ),
              ),
              replies: Type.Array(
                Type.Object(
                  {
                    threadId: Type.Ref("#/$defs/subjectId"),
                    threadRevision: Type.Ref("#/$defs/posSeq"),
                    body: Type.String({ minLength: 1, maxLength: 16448 }),
                    resolve: Type.Boolean(),
                  },
                  { additionalProperties: false },
                ),
                { maxItems: 50 },
              ),
            },
            { additionalProperties: false },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    idToken: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9._-]+$",
    }),
    reviewActorKind: Type.Enum(["human", "bot", "app", "unknown"], {
      type: "string",
    }),
    approvalCoverage: Type.Enum(["complete", "partial", "unknown"], {
      type: "string",
    }),
    forgeDecision: Type.Enum(
      [
        "approved",
        "changes-requested",
        "review-required",
        "none",
        "unavailable",
      ],
      { type: "string" },
    ),
    approvalReviewEvent: Type.Object(
      {
        eventId: Type.Ref("#/$defs/subjectId"),
        revision: Type.Ref("#/$defs/posSeq"),
        occurredAtMs: Type.Ref("#/$defs/epochMs"),
        reviewerId: Type.Ref("#/$defs/subjectId"),
        reviewerKind: Type.Ref("#/$defs/reviewActorKind"),
        actorId: Type.Ref("#/$defs/subjectId"),
        actorKind: Type.Ref("#/$defs/reviewActorKind"),
        reviewId: Type.Ref("#/$defs/subjectId"),
        action: Type.Enum(
          [
            "approved",
            "changes-requested",
            "commented",
            "dismissed",
            "superseded",
          ],
          { type: "string" },
        ),
        reviewedHeadSha: Type.Ref("#/$defs/nullableGitSha40"),
      },
      { additionalProperties: false },
    ),
    approvalRequestEvent: Type.Object(
      {
        eventId: Type.Ref("#/$defs/subjectId"),
        revision: Type.Ref("#/$defs/posSeq"),
        occurredAtMs: Type.Ref("#/$defs/epochMs"),
        reviewerId: Type.Ref("#/$defs/subjectId"),
        reviewerKind: Type.Ref("#/$defs/reviewActorKind"),
        actorId: Type.Ref("#/$defs/subjectId"),
        actorKind: Type.Ref("#/$defs/reviewActorKind"),
        requestId: Type.Ref("#/$defs/subjectId"),
        action: Type.Enum(["requested", "rerequested", "request-removed"], {
          type: "string",
        }),
        requestedHeadSha: Type.Ref("#/$defs/nullableGitSha40"),
      },
      { additionalProperties: false },
    ),
    approvalRequirementEvent: Type.Object(
      {
        eventId: Type.Ref("#/$defs/subjectId"),
        revision: Type.Ref("#/$defs/posSeq"),
        occurredAtMs: Type.Ref("#/$defs/epochMs"),
        action: Type.Literal("requirements-changed"),
        requirementsDigest: Type.Ref("#/$defs/sha256Digest"),
      },
      { additionalProperties: false },
    ),
    approvalEvidence: Type.Object(
      {
        baseRef: Type.Ref("#/$defs/branchName"),
        forgeDecision: Type.Ref("#/$defs/forgeDecision"),
        coverage: Type.Ref("#/$defs/approvalCoverage"),
        decisionChangedAtMs: Type.Optional(Type.Ref("#/$defs/epochMs")),
        requirementsDigest: Type.Optional(Type.Ref("#/$defs/sha256Digest")),
        historySnapshot: Type.Optional(
          Type.Object(
            {
              snapshotDigest: Type.Ref("#/$defs/sha256Digest"),
              page: Type.Ref("#/$defs/nonNegSeq"),
              totalPages: Type.Integer({ minimum: 1, maximum: 1024 }),
              complete: Type.Boolean(),
            },
            { additionalProperties: false },
          ),
        ),
        events: Type.Array(
          OneOf([
            Type.Ref("#/$defs/approvalReviewEvent"),
            Type.Ref("#/$defs/approvalRequestEvent"),
            Type.Ref("#/$defs/approvalRequirementEvent"),
          ]),
          { minItems: 0, maxItems: 64 },
        ),
      },
      { additionalProperties: false },
    ),
    reviewPage: Type.Object(
      {
        inventoryDigest: Type.Ref("#/$defs/sha256Digest"),
        offset: Type.Ref("#/$defs/nonNegSeq"),
        total: Type.Integer({ minimum: 0, maximum: 10000 }),
      },
      { additionalProperties: false },
    ),
    reviewSummaryFinding: Type.Object(
      {
        sourceKind: Type.Enum(["review-body", "summary-comment"], {
          type: "string",
        }),
        sourceId: Type.Ref("#/$defs/subjectId"),
        sourceRevision: Type.Ref("#/$defs/posSeq"),
        findingId: Type.Ref("#/$defs/subjectId"),
        authorId: Type.Ref("#/$defs/subjectId"),
        body: Type.String({ minLength: 1, maxLength: 8192 }),
      },
      { additionalProperties: false },
    ),
    subjectId: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9._:/-]+$",
    }),
    hex128: Type.String({
      minLength: 32,
      maxLength: 32,
      pattern: "^[a-f0-9]{32}$",
    }),
    traceIdHex: Type.String({
      minLength: 32,
      maxLength: 32,
      pattern: "^(?!0{32}$)[a-f0-9]{32}$",
    }),
    spanIdHex: Type.String({
      minLength: 16,
      maxLength: 16,
      pattern: "^(?!0{16}$)[a-f0-9]{16}$",
    }),
    traceparentHeader: Type.String({
      minLength: 55,
      maxLength: 55,
      pattern: "^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$",
    }),
    gitSha40: Type.String({
      minLength: 40,
      maxLength: 40,
      pattern: "^[a-f0-9]{40}$",
    }),
    nullableGitSha40: OneOf([Type.Ref("#/$defs/gitSha40"), Type.Null()]),
    sha256Digest: Type.String({
      minLength: 71,
      maxLength: 71,
      pattern: "^sha256:[a-f0-9]{64}$",
    }),
    base64UrlToken: Type.String({
      minLength: 16,
      maxLength: 512,
      pattern: "^[A-Za-z0-9_-]+$",
    }),
    cursorToken: Type.String({
      minLength: 1,
      maxLength: 4096,
      pattern: "^[A-Za-z0-9_-]+$",
    }),
    repoSlug: Type.String({
      minLength: 3,
      maxLength: 200,
      pattern: "^[a-z0-9._-]+/[a-z0-9._-]+$",
    }),
    repoIconDataUrl: Type.String({
      minLength: 30,
      maxLength: 87500,
      pattern: "^data:image/(?:svg\\+xml|png);base64,[A-Za-z0-9+/]+={0,2}$",
    }),
    branchName: Type.String({ minLength: 1, maxLength: 255 }),
    relativePath: Type.String({
      minLength: 1,
      maxLength: 256,
      pattern: "^(?!.*\\.\\.)[A-Za-z0-9._/-]+$",
    }),
    epochMs: Type.Integer({ minimum: 0, maximum: 9007199254740991 }),
    hubCircuitBreakers: Type.Object(
      {
        complete: Type.Boolean(),
        holds: Type.Array(
          Type.Object(
            {
              scopeId: Type.Ref("#/$defs/idToken"),
              cause: Type.Enum(["unreachable", "server-fault"], {
                type: "string",
              }),
              heldSinceAtMs: Type.Ref("#/$defs/epochMs"),
              recovery: OneOf([
                Type.Object(
                  {
                    state: Type.Literal("open"),
                    nextProbeAtMs: Type.Ref("#/$defs/epochMs"),
                  },
                  { additionalProperties: false },
                ),
                Type.Object(
                  {
                    state: Type.Literal("half-open"),
                    probeExpiresAtMs: Type.Ref("#/$defs/epochMs"),
                  },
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
    ),
    durationMs: Type.Integer({ minimum: 0, maximum: 86400000 }),
    posSeq: Type.Integer({ minimum: 1, maximum: 9007199254740991 }),
    nonNegSeq: Type.Integer({ minimum: 0, maximum: 9007199254740991 }),
    nullableString: OneOf([
      Type.String({ minLength: 1, maxLength: 256 }),
      Type.Null(),
    ]),
    nullableSubjectId: OneOf([Type.Ref("#/$defs/subjectId"), Type.Null()]),
    nullableCursorToken: OneOf([Type.Ref("#/$defs/cursorToken"), Type.Null()]),
    nullableEpochMs: OneOf([Type.Ref("#/$defs/epochMs"), Type.Null()]),
    nullableDurationMs: OneOf([Type.Ref("#/$defs/durationMs"), Type.Null()]),
    nullableNonNegSeq: OneOf([Type.Ref("#/$defs/nonNegSeq"), Type.Null()]),
    nullableLineNumber: OneOf([
      Type.Integer({ minimum: 1, maximum: 10000000 }),
      Type.Null(),
    ]),
    sourceComment: Type.Object(
      {
        author: Type.String({ minLength: 1, maxLength: 128 }),
        body: Type.String({ minLength: 1, maxLength: 8192 }),
        createdAtMs: Type.Ref("#/$defs/epochMs"),
        authorTrust: Type.Optional(
          Type.Enum(["writer", "app", "outside", "unknown"], {
            type: "string",
          }),
        ),
        clipped: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: false },
    ),
    replyMeta: Type.Object(
      {
        serverTimeMs: Type.Ref("#/$defs/epochMs"),
        traceId: Type.Ref("#/$defs/traceIdHex"),
        spanId: Type.Optional(Type.Ref("#/$defs/spanIdHex")),
        requestId: Type.Optional(Type.Ref("#/$defs/idToken")),
        retryMs: Type.Optional(Type.Ref("#/$defs/nullableDurationMs")),
      },
      { additionalProperties: false },
    ),
    pageInfo: Type.Object(
      {
        limit: Type.Integer({ minimum: 1, maximum: 200 }),
        nextCursor: Type.Ref("#/$defs/nullableCursorToken"),
        hasMore: Type.Boolean(),
        watermarkRevision: Type.Ref("#/$defs/nonNegSeq"),
        totalEstimate: Type.Ref("#/$defs/nullableNonNegSeq"),
      },
      { additionalProperties: false },
    ),
    sortDirection: Type.Enum(["asc", "desc"], { type: "string" }),
    labelFilter: Type.Object(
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
    ),
    workflowState: Type.Enum(
      ["done", "in-progress", "queued", "blocked", "backlogged", "cancelled"],
      { type: "string" },
    ),
    driveState: Type.Enum(
      [
        "driving",
        "parked",
        "stale",
        "converged",
        "ready",
        "checking",
        "stopped",
        "held",
      ],
      { type: "string" },
    ),
    blockerKind: Type.Enum(
      [
        "human-decision",
        "conflict",
        "ci-failing",
        "stopped",
        "hold",
        "review-needed",
        "dependency-blocked",
      ],
      { type: "string" },
    ),
    weightedLane: Type.Enum(["core", "tactical", "peripheral", "bug-other"], {
      type: "string",
    }),
    mergeReadiness: Type.Enum(["ready", "checking", "blocked"], {
      type: "string",
    }),
    linkSource: Type.Enum(["tracker", "pr-body", "dispatcher", "manual"], {
      type: "string",
    }),
    issueDependencyRef: Type.Object(
      {
        trackerInstanceId: Type.Ref("#/$defs/subjectId"),
        namespace: Type.Ref("#/$defs/subjectId"),
        issueId: Type.Ref("#/$defs/subjectId"),
        issueKey: Type.Ref("#/$defs/subjectId"),
      },
      { additionalProperties: false },
    ),
    idempotencyClass: Type.Enum(
      [
        "read-idempotent",
        "state-idempotent",
        "keyed-replay",
        "at-most-once-no-retry",
        "local-one-use-handoff",
      ],
      { type: "string" },
    ),
    ciProvider: Type.Enum(
      ["github-actions", "buildkite", "circleci", "jenkins", "custom"],
      { type: "string" },
    ),
    dutyKind: Type.Enum(
      [
        "notice",
        "labels",
        "board",
        "steward",
        "reflection",
        "epic-accept",
        "followup-settle",
        "red-base-check",
        "release-tag",
        "progress-review",
        "conflict-rate-refresh",
      ],
      { type: "string" },
    ),
    artifactKind: Type.Enum(
      [
        "patch",
        "pr-draft",
        "review-reply",
        "followup-verdict",
        "tracker-update",
        "evidence",
        "log-summary",
        "steward-record",
      ],
      { type: "string" },
    ),
    errorCode: Type.Enum(
      [
        "invalid-request",
        "digest-mismatch",
        "invalid-cursor",
        "cursor-invalid",
        "unauthorized",
        "signature-invalid",
        "signature-expired",
        "nonce-reused",
        "credential-revoked",
        "token-revoked",
        "credential-suspended",
        "csrf-failed",
        "instance-mismatch",
        "outside-scope",
        "grant-stale",
        "grant-changed",
        "owner-ineligible",
        "authority-unverified",
        "effect-forbidden",
        "not-found",
        "unknown-target",
        "method-not-allowed",
        "stale-revision",
        "stale-generation",
        "stale-recovery-epoch",
        "incarnation-fenced",
        "key-reused",
        "offer-expired",
        "lease-lost",
        "lease-expired",
        "attempt-closed",
        "proposal-mismatch",
        "exclusivity-held",
        "already-consumed",
        "reservation-expired",
        "reconciliation-proof-invalid",
        "scan-boundary-expired",
        "host-conflict",
        "work-stopped",
        "budget-exhausted",
        "cursor-expired",
        "payload-too-large",
        "version-incompatible",
        "rate-limited",
        "internal-defect",
        "quarantine-active",
        "recovery-paused",
        "hub-busy",
        "dependency-unavailable",
        "deadline-passed",
      ],
      { type: "string" },
    ),
    viewerCapability: Type.Enum(
      [
        "work.read",
        "health.read",
        "fleet.read",
        "work.operate",
        "fleet.admin",
        "work.merge",
        "hub.export",
        "teams.configure",
      ],
      { type: "string" },
    ),
    actorAttribution: Type.Object(
      {
        sourceSystem: Type.Enum(
          ["github", "linear", "hub", "local", "integration"],
          { type: "string" },
        ),
        externalActorId: Type.String({ minLength: 1, maxLength: 128 }),
        principalId: Type.Ref("#/$defs/nullableSubjectId"),
      },
      { additionalProperties: false },
    ),
    contextBundleRole: Type.Enum(
      ["rules", "skills", "docs", "knowledge", "tools"],
      { type: "string" },
    ),
    contextBundleRef: Type.Object(
      {
        bundleId: Type.Ref("#/$defs/idToken"),
        repoId: Type.Ref("#/$defs/repoSlug"),
        commitSha: Type.Ref("#/$defs/gitSha40"),
        digest: Type.Ref("#/$defs/sha256Digest"),
        role: Type.Ref("#/$defs/contextBundleRole"),
      },
      { additionalProperties: false },
    ),
    appliedContextBundle: Type.Object(
      {
        bundleId: Type.Ref("#/$defs/idToken"),
        repoId: Type.Ref("#/$defs/repoSlug"),
        commitSha: Type.Ref("#/$defs/gitSha40"),
        digest: Type.Ref("#/$defs/sha256Digest"),
      },
      { additionalProperties: false },
    ),
    connectorProfileId: Type.String({
      minLength: 3,
      maxLength: 128,
      pattern: "^[a-z][a-z0-9-]*:[a-z0-9._-]+$",
    }),
    tokenBreakdownEntry: Type.Object(
      {
        provider: Type.String({
          minLength: 1,
          maxLength: 64,
          pattern: "^[a-z][a-z0-9-]*$",
        }),
        model: Type.String({ minLength: 1, maxLength: 128 }),
        stage: Type.Optional(Type.Ref("#/$defs/subjectId")),
        inputTokens: Type.Ref("#/$defs/nonNegSeq"),
        outputTokens: Type.Ref("#/$defs/nonNegSeq"),
        cacheReadTokens: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        cacheWriteTokens: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        reasoningTokens: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        startedAtMs: Type.Ref("#/$defs/epochMs"),
        endedAtMs: Type.Ref("#/$defs/epochMs"),
        sourceEventId: Type.Optional(Type.Ref("#/$defs/idToken")),
      },
      { additionalProperties: false },
    ),
    usageMetrics: Type.Object(
      {
        inputTokens: Type.Ref("#/$defs/nonNegSeq"),
        outputTokens: Type.Ref("#/$defs/nonNegSeq"),
        cachedInputTokens: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        estimatedCostMicroUsd: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        longCacheWriteTokens: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        modelCalls: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        cacheMisses: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        turns: Type.Optional(Type.Ref("#/$defs/nonNegSeq")),
        tokenBreakdown: Type.Array(Type.Ref("#/$defs/tokenBreakdownEntry"), {
          minItems: 1,
          maxItems: 128,
        }),
      },
      { additionalProperties: false },
    ),
    learningSignal: Type.Object(
      {
        signalId: Type.Ref("#/$defs/idToken"),
        category: Type.Enum(
          ["scaffolding", "config", "procedure", "gate", "rule"],
          { type: "string" },
        ),
        targetRef: Type.Ref("#/$defs/subjectId"),
        summaryDigest: Type.Ref("#/$defs/sha256Digest"),
        artifactId: Type.Optional(Type.Ref("#/$defs/idToken")),
      },
      { additionalProperties: false },
    ),
    hostScope: Type.Object(
      {
        repositories: Type.Array(Type.Ref("#/$defs/repoSlug"), {
          maxItems: 500,
        }),
        queues: Type.Array(Type.Ref("#/$defs/subjectId"), { maxItems: 500 }),
        integrationNamespaces: Type.Optional(
          Type.Array(Type.Ref("#/$defs/subjectId"), { maxItems: 100 }),
        ),
        sourceBindings: Type.Optional(
          Type.Array(
            Type.Object(
              {
                sourceInstanceId: Type.Ref("#/$defs/subjectId"),
                scope: Type.Ref("#/$defs/subjectId"),
                factFamilies: Type.Array(
                  Type.Enum(["tracker", "forge", "ci", "inventory"], {
                    type: "string",
                  }),
                  { minItems: 1, maxItems: 16 },
                ),
                trackerFactFamilies: Type.Optional(
                  Type.Array(
                    Type.Enum(
                      [
                        "issue-state",
                        "assignee",
                        "labels",
                        "comments",
                        "links",
                      ],
                      { type: "string" },
                    ),
                    { minItems: 1, maxItems: 16 },
                  ),
                ),
                ciProviders: Type.Optional(
                  Type.Array(Type.Ref("#/$defs/ciProvider"), {
                    minItems: 1,
                    maxItems: 16,
                  }),
                ),
              },
              { additionalProperties: false },
            ),
            { maxItems: 100 },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    rfc9421HeaderContext: Type.Object(
      {
        instanceId: Type.Ref("#/$defs/idToken"),
        credentialId: Type.Ref("#/$defs/idToken"),
        incarnation: Type.Ref("#/$defs/idToken"),
        authorityGeneration: Type.Ref("#/$defs/posSeq"),
        recoveryEpoch: Type.Ref("#/$defs/nonNegSeq"),
        createdSec: Type.Ref("#/$defs/nonNegSeq"),
        expiresSec: Type.Ref("#/$defs/posSeq"),
        nonce: Type.Ref("#/$defs/base64UrlToken"),
        contentDigest: Type.String({
          minLength: 53,
          maxLength: 64,
          pattern: "^sha-256=:[A-Za-z0-9+/=]{43,44}:$",
        }),
        traceparent: Type.Optional(Type.Ref("#/$defs/traceparentHeader")),
      },
      { additionalProperties: false },
    ),
    signedReplyHeaderContext: Type.Object(
      {
        status: Type.Integer({ minimum: 100, maximum: 599 }),
        instanceId: Type.Ref("#/$defs/idToken"),
        recoveryEpoch: Type.Ref("#/$defs/nonNegSeq"),
        opKind: Type.String({ minLength: 1, maxLength: 64 }),
        opVersion: Type.Ref("#/$defs/posSeq"),
        requestNonce: Type.Optional(Type.Ref("#/$defs/base64UrlToken")),
        challenge: Type.Optional(Type.Ref("#/$defs/base64UrlToken")),
        contentDigest: Type.String({
          minLength: 53,
          maxLength: 64,
          pattern: "^sha-256=:[A-Za-z0-9+/=]{43,44}:$",
        }),
        traceparent: Type.Optional(Type.Ref("#/$defs/traceparentHeader")),
      },
      { additionalProperties: false },
    ),
    errorEnvelope: Type.Object(
      {
        kind: Type.Literal("error"),
        v: Type.Literal(1),
        id: Type.Ref("#/$defs/idToken"),
        replyTo: Type.Optional(Type.Ref("#/$defs/idToken")),
        meta: Type.Optional(Type.Ref("#/$defs/replyMeta")),
        payload: Type.Object(
          {
            code: Type.Ref("#/$defs/errorCode"),
            reason: Type.String({ minLength: 1, maxLength: 512 }),
            retryMs: Type.Optional(Type.Ref("#/$defs/durationMs")),
            traceId: Type.Optional(Type.Ref("#/$defs/idToken")),
            details: Type.Optional(
              OpaqueMap(
                OneOf([
                  Type.String({ maxLength: 256 }),
                  Type.Integer({
                    minimum: -9007199254740991,
                    maximum: 9007199254740991,
                  }),
                  Type.Boolean(),
                  Type.Null(),
                ]),
                {
                  maxProperties: 16,
                  propertyNames: { pattern: "^[a-z][A-Za-z0-9]{0,63}$" },
                },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    ...commonMerge,
  },
};
