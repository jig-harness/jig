// Scope: the host definitions of the hosted hub contract, part 2 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/host.schema.json.
import { Type } from "typebox";
import { BoundedCode, OneOf } from "../portable.ts";

const resultDetails = {
  artifactDigests: Type.Optional(
    Type.Array(Type.Ref("#/$defs/workResultArtifactDigest"), {
      maxItems: 32,
    }),
  ),
  runEvidence: Type.Optional(Type.Ref("#/$defs/runEvidence")),
  executionMeta: Type.Optional(Type.Ref("#/$defs/workResultExecutionMeta")),
  usage: Type.Optional(Type.Ref("common.schema.json#/$defs/usageMetrics")),
  actorAttribution: Type.Optional(
    Type.Ref("common.schema.json#/$defs/actorAttribution"),
  ),
  learningSignals: Type.Optional(
    Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
      maxItems: 20,
    }),
  ),
  summary: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  completedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
};

export const hostPart2 = {
  hostStatusReply: Type.Object(
    {
      kind: Type.Literal("host.status.recorded"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          acceptedSampleSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostHeldStateRequest: Type.Object(
    {
      kind: Type.Literal("host.held-state"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          includePriorIncarnations: Type.Optional(Type.Boolean()),
          pageCursor: Type.Optional(
            Type.Ref("common.schema.json#/$defs/cursorToken"),
          ),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostHeldStateReply: Type.Object(
    {
      kind: Type.Literal("host.held-state"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          hostId: Type.Ref("common.schema.json#/$defs/hex128"),
          activeIncarnation: Type.Ref("common.schema.json#/$defs/idToken"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          complete: Type.Boolean(),
          page: Type.Ref("common.schema.json#/$defs/pageInfo"),
          activeLeases: Type.Array(
            Type.Object(
              {
                leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
                incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
                leaseExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
              },
              { additionalProperties: false },
            ),
            { maxItems: 200 },
          ),
          ownerLeases: Type.Array(
            Type.Object(
              {
                ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
                ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
                incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
                leaseExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
              },
              { additionalProperties: false },
            ),
            { maxItems: 200 },
          ),
          pendingReservations: Type.Array(
            Type.Object(
              {
                reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
                workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
                effectKind: Type.Ref("effects.schema.json#/$defs/effectKind"),
                target: Type.Ref("effects.schema.json#/$defs/effectTarget"),
                incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
                expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
              },
              { additionalProperties: false },
            ),
            { maxItems: 200 },
          ),
          uncertainEffects: Type.Array(
            Type.Object(
              {
                reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
                invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
                workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
                effectKind: Type.Ref("effects.schema.json#/$defs/effectKind"),
                target: Type.Ref("effects.schema.json#/$defs/effectTarget"),
                incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
                state: Type.Enum(
                  ["possibly-started", "running", "possibly-sent", "escalated"],
                  { type: "string" },
                ),
                admittedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
              },
              { additionalProperties: false },
            ),
            { maxItems: 200 },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workClaimRequest: Type.Object(
    {
      kind: Type.Literal("work.claim"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          offerId: Type.Ref("common.schema.json#/$defs/hex128"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          ownerLeaseId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/hex128"),
          ),
          ownerGeneration: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workGrantedReply: Type.Object(
    {
      kind: Type.Literal("work.granted"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
          hostId: Type.Ref("common.schema.json#/$defs/hex128"),
          incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
          leaseExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          target: OneOf([
            Type.Ref("#/$defs/workOfferTarget"),
            Type.Ref("#/$defs/dutyOfferTarget"),
          ]),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          replayed: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workDeclineRequest: Type.Object(
    {
      kind: Type.Literal("work.decline"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          offerId: Type.Ref("common.schema.json#/$defs/hex128"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          toolRetryInMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/durationMs"),
          ),
          reason: Type.Enum(
            [
              "no-capacity",
              "account-wall",
              "workspace-unavailable",
              "tool-mismatch",
              "policy-refused",
              "draining",
              "bundle-unavailable",
              "connector-unapproved",
            ],
            { type: "string" },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workDeclineReply: Type.Object(
    {
      kind: Type.Literal("work.declined"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          offerId: Type.Ref("common.schema.json#/$defs/hex128"),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  leaseRenewRequest: Type.Object(
    {
      kind: Type.Literal("lease.renew"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          leases: Type.Array(
            Type.Object(
              {
                leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
              },
              { additionalProperties: false },
            ),
            { minItems: 0, maxItems: 200 },
          ),
          ownerLeases: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                  repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
                  ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
                },
                { additionalProperties: false },
              ),
              { minItems: 0, maxItems: 200 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  leaseRenewReply: Type.Object(
    {
      kind: Type.Literal("lease.renewed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          results: Type.Array(
            Type.Object(
              {
                leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                status: Type.Enum(
                  [
                    "renewed",
                    "lease-lost",
                    "lease-expired",
                    "work-stopped",
                    "grant-stale",
                    "incarnation-fenced",
                    "attempt-closed",
                    "quarantine-active",
                  ],
                  { type: "string" },
                ),
                leaseExpiresAtMs: Type.Optional(
                  Type.Ref("common.schema.json#/$defs/epochMs"),
                ),
                stopReason: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 256 }),
                ),
              },
              { additionalProperties: false },
            ),
            { minItems: 0, maxItems: 200 },
          ),
          ownerResults: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
                  status: Type.Enum(
                    [
                      "renewed",
                      "lease-lost",
                      "lease-expired",
                      "owner-ineligible",
                      "grant-stale",
                      "incarnation-fenced",
                      "quarantine-active",
                    ],
                    { type: "string" },
                  ),
                  leaseExpiresAtMs: Type.Optional(
                    Type.Ref("common.schema.json#/$defs/epochMs"),
                  ),
                },
                { additionalProperties: false },
              ),
              { minItems: 0, maxItems: 200 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  leaseReleaseRequest: Type.Object(
    {
      kind: Type.Literal("lease.release"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            reason: Type.Enum(
              [
                "completed",
                "superseded",
                "stopped",
                "host-shutdown",
                "refused-before-launch",
                "tracker-rate-limited",
                "source-ineligible",
                "runner-budget-exhausted",
                "runner-tool-unavailable",
              ],
              { type: "string" },
            ),
            retryAtMs: Type.Optional(
              Type.Ref("common.schema.json#/$defs/epochMs"),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            reason: Type.Enum(["host-shutdown", "draining", "handover"], {
              type: "string",
            }),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  leaseReleaseReply: Type.Object(
    {
      kind: Type.Literal("lease.released"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: OneOf([
        Type.Object(
          {
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            releasedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            exclusivityStillHeld: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            releasedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            exclusivityStillHeld: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  workResultArtifactDigest: Type.Object(
    {
      artifactId: Type.Ref("common.schema.json#/$defs/idToken"),
      kind: Type.Ref("common.schema.json#/$defs/artifactKind"),
      digest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      sizeBytes: Type.Integer({ minimum: 0, maximum: 67108864 }),
    },
    { additionalProperties: false },
  ),
  runEvidence: Type.Object(
    {
      runId: Type.Ref("common.schema.json#/$defs/subjectId"),
      parentRunId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/subjectId"),
      ),
      stage: Type.Ref("common.schema.json#/$defs/subjectId"),
      coverage: Type.Enum(["complete", "partial", "unknown"], {
        type: "string",
      }),
      billingClass: Type.Enum(
        ["metered", "subscription", "estimate", "unknown"],
        { type: "string" },
      ),
      includesChildren: Type.Boolean(),
      priceRevision: Type.Optional(
        Type.Ref("common.schema.json#/$defs/subjectId"),
      ),
      charges: Type.Optional(
        Type.Array(Type.Ref("#/$defs/providerCharge"), {
          minItems: 1,
          maxItems: 64,
        }),
      ),
      verification: Type.Optional(
        Type.Array(Type.Ref("#/$defs/verificationReceipt"), {
          minItems: 1,
          maxItems: 64,
        }),
      ),
    },
    { additionalProperties: false },
  ),
  providerCharge: Type.Object(
    {
      provider: Type.Ref("common.schema.json#/$defs/subjectId"),
      accountId: Type.Ref("common.schema.json#/$defs/subjectId"),
      chargeId: Type.Ref("common.schema.json#/$defs/subjectId"),
      revision: Type.Ref("common.schema.json#/$defs/posSeq"),
      amountMicros: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      currency: Type.String({
        minLength: 3,
        maxLength: 3,
        pattern: "^[A-Z]{3}$",
      }),
      occurredAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    },
    { additionalProperties: false },
  ),
  verificationReceipt: Type.Object(
    {
      checkId: Type.Ref("common.schema.json#/$defs/subjectId"),
      definitionDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      treeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      policyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
      revision: Type.Ref("common.schema.json#/$defs/posSeq"),
      outcome: Type.Enum(
        ["passed", "failed", "partial", "skipped", "cancelled", "unknown"],
        { type: "string" },
      ),
      artifactDigest: Type.Optional(
        Type.Ref("common.schema.json#/$defs/sha256Digest"),
      ),
      observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    },
    { additionalProperties: false },
  ),
  workResultExecutionMeta: Type.Object(
    {
      procedure: Type.Ref("common.schema.json#/$defs/subjectId"),
      place: Type.Optional(BoundedCode),
      model: Type.String({ minLength: 1, maxLength: 128 }),
      effort: Type.Optional(
        Type.Enum(["low", "medium", "high", "max"], { type: "string" }),
      ),
      exitCode: Type.Integer({ minimum: 0, maximum: 255 }),
      durationMs: Type.Ref("common.schema.json#/$defs/durationMs"),
      appliedContextBundles: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/appliedContextBundle"), {
          maxItems: 32,
        }),
      ),
      approvedConnectorIds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/connectorProfileId"), {
          maxItems: 32,
        }),
      ),
    },
    { additionalProperties: false },
  ),
  workResultProposalPayload: Type.Object(
    {
      idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
      leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
      resultKind: Type.Literal("proposal"),
      outcome: Type.Literal("proposed"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      patchDigest: Type.Optional(
        Type.Ref("common.schema.json#/$defs/sha256Digest"),
      ),
      approvalId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{24}$" })),
      publicationPreview: Type.Optional(
        Type.Ref("common.schema.json#/$defs/publicationPreview"),
      ),
      unrelatedChecks: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          maxItems: 64,
        }),
      ),
      reviewAnswers: Type.Optional(
        Type.Array(
          Type.Object(
            {
              threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
              answer: Type.Enum(
                ["fixed", "answered", "deferred", "person", "rejected"],
                { type: "string" },
              ),
            },
            { additionalProperties: false },
          ),
          { maxItems: 200 },
        ),
      ),
      ...resultDetails,
    },
    { additionalProperties: false },
  ),
  workResultTerminalPayload: Type.Object(
    {
      idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
      leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
      resultKind: Type.Literal("terminal"),
      outcome: Type.Enum(["completed", "refused", "failed", "aborted"], {
        type: "string",
      }),
      roundComparisonMoved: Type.Optional(Type.Literal(true)),
      roundConflictGone: Type.Optional(Type.Literal(true)),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      patchDigest: Type.Optional(
        Type.Ref("common.schema.json#/$defs/sha256Digest"),
      ),
      ...resultDetails,
    },
    { additionalProperties: false },
  ),
  workResultQuestionPayload: Type.Object(
    {
      idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
      leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
      resultKind: Type.Literal("terminal"),
      outcome: Type.Literal("asked"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      question: Type.Ref("common.schema.json#/$defs/parkedDecision"),
      ...resultDetails,
    },
    { additionalProperties: false },
  ),
  workResultRequest: Type.Object(
    {
      kind: Type.Literal("work.result"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Ref("#/$defs/workResultProposalPayload"),
        Type.Ref("#/$defs/workResultTerminalPayload"),
        Type.Ref("#/$defs/workResultQuestionPayload"),
      ]),
    },
    { additionalProperties: false },
  ),
  workResultReply: Type.Object(
    {
      kind: Type.Literal("work.result.recorded"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          resultKind: Type.Enum(["proposal", "terminal"], { type: "string" }),
          attemptClosed: Type.Boolean(),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  worldReadRequest: Type.Object(
    {
      kind: Type.Literal("world.read"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          reviewContinuation: Type.Optional(
            Type.Ref("common.schema.json#/$defs/reviewPage"),
          ),
          include: Type.Array(
            Type.Enum(
              [
                "pr",
                "tracker",
                "ci",
                "threads",
                "followup",
                "policy",
                "waivers",
                "receipts",
                "review",
              ],
              { type: "string" },
            ),
            { minItems: 1, maxItems: 8 },
          ),
          authorTrust: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  worldReadReply: Type.Object(
    {
      kind: Type.Literal("world.snapshot"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          headSha: Type.Optional(
            Type.Ref("common.schema.json#/$defs/gitSha40"),
          ),
          baseSha: Type.Optional(
            Type.Ref("common.schema.json#/$defs/gitSha40"),
          ),
          snapshotDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          pr: Type.Optional(
            Type.Object(
              {
                prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
                branch: Type.Ref("common.schema.json#/$defs/branchName"),
                headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
                baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
                mergeSha: Type.Optional(
                  Type.Ref("common.schema.json#/$defs/gitSha40"),
                ),
                mergeableState: Type.Enum(
                  ["clean", "dirty", "blocked", "behind", "unknown"],
                  { type: "string" },
                ),
                title: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 256 }),
                ),
                body: Type.Optional(Type.String({ maxLength: 32768 })),
              },
              { additionalProperties: false },
            ),
          ),
          tracker: Type.Optional(
            Type.Object(
              {
                sourceInstanceId: Type.Ref(
                  "common.schema.json#/$defs/subjectId",
                ),
                itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
                state: Type.String({ minLength: 1, maxLength: 64 }),
                labels: Type.Array(
                  Type.String({ minLength: 1, maxLength: 64 }),
                  { maxItems: 64 },
                ),
                subjects: Type.Optional(
                  Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
                    maxItems: 50,
                  }),
                ),
                title: Type.Optional(
                  Type.String({ minLength: 1, maxLength: 256 }),
                ),
                body: Type.Optional(Type.String({ maxLength: 32768 })),
                comments: Type.Optional(
                  Type.Array(
                    Type.Ref("common.schema.json#/$defs/sourceComment"),
                    { maxItems: 50 },
                  ),
                ),
              },
              { additionalProperties: false },
            ),
          ),
          reviewPage: Type.Optional(
            Type.Ref("common.schema.json#/$defs/reviewPage"),
          ),
          summaryFindings: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/reviewSummaryFinding"),
              { minItems: 0, maxItems: 200 },
            ),
          ),
          threads: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
                  path: Type.Optional(
                    Type.Ref("common.schema.json#/$defs/relativePath"),
                  ),
                  line: Type.Optional(
                    Type.Ref("common.schema.json#/$defs/nullableLineNumber"),
                  ),
                  resolved: Type.Boolean(),
                  comments: Type.Optional(
                    Type.Array(
                      Type.Ref("common.schema.json#/$defs/sourceComment"),
                      { maxItems: 50 },
                    ),
                  ),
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
                  provider: Type.Ref("common.schema.json#/$defs/ciProvider"),
                  runId: Type.Ref("common.schema.json#/$defs/idToken"),
                  runAttempt: Type.Ref("common.schema.json#/$defs/posSeq"),
                  checkName: Type.String({ minLength: 1, maxLength: 128 }),
                  logExcerpt: Type.Optional(Type.String({ maxLength: 16384 })),
                },
                { additionalProperties: false },
              ),
              { maxItems: 64 },
            ),
          ),
          followup: Type.Optional(
            Type.Object(
              {
                mergeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
                owedArms: Type.Array(
                  Type.Ref("common.schema.json#/$defs/subjectId"),
                  { minItems: 1, maxItems: 16 },
                ),
              },
              { additionalProperties: false },
            ),
          ),
          policy: Type.Optional(
            Type.Object(
              {
                policyDigest: Type.Ref(
                  "common.schema.json#/$defs/sha256Digest",
                ),
                policyVersion: Type.Ref("common.schema.json#/$defs/posSeq"),
                mergeDelegated: Type.Boolean(),
              },
              { additionalProperties: false },
            ),
          ),
          waivers: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  waiverId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  scope: Type.String({ minLength: 1, maxLength: 128 }),
                  reason: Type.String({ minLength: 1, maxLength: 256 }),
                  expiresAtMs: Type.Ref(
                    "common.schema.json#/$defs/nullableEpochMs",
                  ),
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
                  receiptId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
                  outcome: Type.String({ minLength: 1, maxLength: 64 }),
                  recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                },
                { additionalProperties: false },
              ),
              { maxItems: 64 },
            ),
          ),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ownerLeaseAcquireRequest: Type.Object(
    {
      kind: Type.Literal("owner.lease.acquire"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ownerLeaseAcquireReply: Type.Object(
    {
      kind: Type.Literal("owner.lease.granted"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
          ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          leaseExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          drainMarginMs: Type.Ref("common.schema.json#/$defs/durationMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  gcCandidatesRequest: Type.Object(
    {
      kind: Type.Literal("gc.candidates"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          maxItems: Type.Integer({ minimum: 1, maximum: 200 }),
          sinceAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  gcCandidatesReply: Type.Object(
    {
      kind: Type.Literal("gc.candidates"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          candidates: Type.Array(
            Type.Object(
              {
                workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                branch: Type.Ref("common.schema.json#/$defs/branchName"),
                safeToPruneAfterAtMs: Type.Ref(
                  "common.schema.json#/$defs/epochMs",
                ),
              },
              { additionalProperties: false },
            ),
            { maxItems: 200 },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
};
