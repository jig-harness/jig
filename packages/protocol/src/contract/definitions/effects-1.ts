// Scope: the effects definitions of the hosted hub contract, part 1 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/effects.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const effectsPart1 = {
  effectKind: Type.Enum(
    ["launch", "git.push", "forge.write", "tracker.write", "pr.merge"],
    { type: "string" },
  ),
  launchTarget: Type.Object(
    {
      workflow: Type.Enum(
        [
          "pickup",
          "conflict.resolve",
          "review.respond",
          "ci.repair",
          "followup.execute",
          "owner.duty",
        ],
        { type: "string" },
      ),
      model: Type.String({ minLength: 1, maxLength: 128 }),
      runnerChoice: Type.Optional(
        Type.String({ minLength: 1, maxLength: 512 }),
      ),
      route: Type.Optional(
        Type.Object(
          {
            runner: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
            effort: Type.Optional(
              Type.Enum(["low", "medium", "high", "max"], { type: "string" }),
            ),
            tier: Type.Optional(
              Type.Enum(["simple", "standard", "complex"], { type: "string" }),
            ),
            supplier: Type.Optional(
              Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      workspaceDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
      reviewAssignment: Type.Optional(Type.Ref("#/$defs/reviewAssignment")),
    },
    {
      additionalProperties: false,
      dependentSchemas: {
        reviewAssignment: {
          properties: { workflow: { const: "review.respond" } },
        },
      },
    },
  ),
  reviewAssignment: Type.Object(
    {
      inventoryDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      offset: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      count: Type.Integer({ minimum: 1, maximum: 200 }),
      total: Type.Integer({ minimum: 1, maximum: 10000 }),
      orderId: Type.Ref("common.schema.json#/$defs/idToken"),
      assignmentDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      predecessorReservationId: OneOf([
        Type.Null(),
        Type.Ref("common.schema.json#/$defs/hex128"),
      ]),
    },
    {
      additionalProperties: false,
      oneOf: [
        {
          properties: {
            offset: { const: 0 },
            predecessorReservationId: { type: "null" },
          },
        },
        {
          properties: {
            offset: { type: "integer", minimum: 1 },
            predecessorReservationId: {
              $ref: "common.schema.json#/$defs/hex128",
            },
          },
        },
      ],
    },
  ),
  reviewPageResult: Type.Object(
    {
      assignmentDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      resultDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
    },
    { additionalProperties: false },
  ),
  gitPushTarget: Type.Object(
    {
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      branch: Type.Ref("common.schema.json#/$defs/branchName"),
      expectedHeadSha: Type.Ref("common.schema.json#/$defs/nullableGitSha40"),
      expectedNewHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      publicationDecisionId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/idToken"),
      ),
      patchDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
    },
    { additionalProperties: false },
  ),
  forgePrOpenTarget: Type.Object(
    {
      action: Type.Literal("pr-open"),
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      baseBranch: Type.Ref("common.schema.json#/$defs/branchName"),
      headBranch: Type.Ref("common.schema.json#/$defs/branchName"),
      titleDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
    },
    { additionalProperties: false },
  ),
  forgePrWriteTarget: Type.Object(
    {
      action: Type.Enum(
        [
          "pr-ready",
          "comment",
          "reply-thread",
          "resolve-thread",
          "label-set",
          "release-tag",
        ],
        { type: "string" },
      ),
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
      threadId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
      threadRevision: Type.Optional(
        Type.Ref("common.schema.json#/$defs/posSeq"),
      ),
      publicationDecisionId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/idToken"),
      ),
    },
    { additionalProperties: false },
  ),
  forgeRerunChecksTarget: Type.Object(
    {
      action: Type.Literal("rerun-checks"),
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99999999 })),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      runId: Type.String({ pattern: "^[1-9][0-9]{0,14}$", maxLength: 15 }),
      runAttempt: Type.Ref("common.schema.json#/$defs/posSeq"),
      authorizedReruns: Type.Ref("common.schema.json#/$defs/posSeq"),
      bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
    },
    { additionalProperties: false },
  ),
  forgeWriteTarget: OneOf([
    Type.Ref("#/$defs/forgePrOpenTarget"),
    Type.Ref("#/$defs/forgePrWriteTarget"),
    Type.Ref("#/$defs/forgeRerunChecksTarget"),
  ]),
  trackerWriteTarget: OneOf([
    Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        action: Type.Literal("assign"),
        assignee: Type.Ref("common.schema.json#/$defs/nullableString"),
        bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        bindingAuthorityGeneration: Type.Ref(
          "common.schema.json#/$defs/posSeq",
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        action: Type.Literal("state-transition"),
        targetState: Type.String({ minLength: 1, maxLength: 64 }),
        bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        bindingAuthorityGeneration: Type.Ref(
          "common.schema.json#/$defs/posSeq",
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        action: Type.Literal("label-set"),
        labels: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          maxItems: 64,
        }),
        bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        bindingAuthorityGeneration: Type.Ref(
          "common.schema.json#/$defs/posSeq",
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        action: Type.Literal("comment"),
        bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        bindingAuthorityGeneration: Type.Ref(
          "common.schema.json#/$defs/posSeq",
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        action: Type.Literal("create-followup"),
        titleDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        bodyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        assignee: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableString"),
        ),
        labels: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
            maxItems: 64,
          }),
        ),
        bindingAuthorityGeneration: Type.Ref(
          "common.schema.json#/$defs/posSeq",
        ),
      },
      { additionalProperties: false },
    ),
  ]),
  prMergeTarget: Type.Object(
    {
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      expectedHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      mergeMethod: Type.Enum(["squash", "merge", "rebase"], { type: "string" }),
      bindingAuthorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
    },
    { additionalProperties: false },
  ),
  effectTarget: OneOf([
    Type.Ref("#/$defs/launchTarget"),
    Type.Ref("#/$defs/gitPushTarget"),
    Type.Ref("#/$defs/forgePrOpenTarget"),
    Type.Ref("#/$defs/forgePrWriteTarget"),
    Type.Ref("#/$defs/forgeRerunChecksTarget"),
    Type.Ref("#/$defs/trackerWriteTarget"),
    Type.Ref("#/$defs/prMergeTarget"),
  ]),
  effectReserveRequest: Type.Object(
    {
      kind: Type.Literal("effect.reserve"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            expectedEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            effectKind: Type.Literal("launch"),
            effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ownerLeaseId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            ownerGeneration: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            target: Type.Ref("#/$defs/launchTarget"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            expectedEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            effectKind: Type.Literal("git.push"),
            effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ownerLeaseId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            ownerGeneration: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            target: Type.Ref("#/$defs/gitPushTarget"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            expectedEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            effectKind: Type.Literal("forge.write"),
            effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ownerLeaseId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            ownerGeneration: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            target: Type.Ref("#/$defs/forgeWriteTarget"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            expectedEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            effectKind: Type.Literal("tracker.write"),
            effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ownerLeaseId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            ownerGeneration: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            target: Type.Ref("#/$defs/trackerWriteTarget"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
            leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            expectedEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            effectKind: Type.Literal("pr.merge"),
            effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ownerLeaseId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/hex128"),
            ),
            ownerGeneration: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            target: Type.Ref("#/$defs/prMergeTarget"),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  effectReservedReply: Type.Object(
    {
      kind: Type.Literal("effect.reserved"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          effectKind: Type.Ref("#/$defs/effectKind"),
          effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  journalChainEntry: Type.Object(
    {
      seq: Type.Ref("common.schema.json#/$defs/posSeq"),
      prevDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      entryKind: Type.Enum(
        ["consume-pending", "handoff-started", "burned-unused"],
        { type: "string" },
      ),
      reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
      invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
      recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      entryDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
    },
    { additionalProperties: false },
  ),
  effectConsumeRequest: Type.Object(
    {
      kind: Type.Literal("effect.consume"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          leaseId: Type.Ref("common.schema.json#/$defs/hex128"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
          journalTipSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          journalTipDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          anchorExtension: Type.Optional(
            Type.Array(Type.Ref("#/$defs/journalChainEntry"), {
              minItems: 1,
              maxItems: 256,
            }),
          ),
          patchDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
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
  effectAdmittedReply: Type.Object(
    {
      kind: Type.Literal("effect.admitted"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
          effectKind: Type.Ref("#/$defs/effectKind"),
          effectDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          hostId: Type.Ref("common.schema.json#/$defs/hex128"),
          incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          admittedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          receiptExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          evidenceDeadlineAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectRefusedReply: Type.Object(
    {
      kind: Type.Literal("effect.refused"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          reservationId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/hex128"),
          ),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          currentEvidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          code: Type.Ref("common.schema.json#/$defs/errorCode"),
          currentHeadSha: Type.Optional(
            Type.Ref("common.schema.json#/$defs/gitSha40"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectAbandonRequest: Type.Object(
    {
      kind: Type.Literal("effect.abandon"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          reason: Type.Enum(
            [
              "superseded-before-consume",
              "work-stopped",
              "worker-failed",
              "host-shutdown",
            ],
            { type: "string" },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectAbandonReply: Type.Object(
    {
      kind: Type.Literal("effect.abandoned"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          abandonedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectStatusRequest: Type.Object(
    {
      kind: Type.Literal("effect.status"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          { reservationId: Type.Ref("common.schema.json#/$defs/hex128") },
          { additionalProperties: false },
        ),
        Type.Object(
          { idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId") },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  effectStatusReply: Type.Object(
    {
      kind: Type.Literal("effect.status"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/hex128"),
          ),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          effectKind: Type.Ref("#/$defs/effectKind"),
          state: Type.Enum(
            [
              "reserved",
              "abandoned",
              "possibly-started",
              "running",
              "settled",
              "possibly-sent",
              "confirmed-applied",
              "definite-refusal",
              "confirmed-absent",
              "escalated",
              "operator-resolved",
            ],
            { type: "string" },
          ),
          exclusivityHeld: Type.Boolean(),
          admittedAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
          evidenceDeadlineAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
          hubFenceDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          hubFenceVerifiedAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
          lastJournalCheckpointSeq: Type.Optional(
            Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          ),
          lastAnchoredJournalSeq: Type.Optional(
            Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          ),
          lastAnchoredTipDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  appliedProof: OneOf([
    Type.Object(
      {
        kind: Type.Literal("git-push-applied"),
        observedCommitSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("forge-write-applied"),
        forgeRecordId: Type.Ref("common.schema.json#/$defs/subjectId"),
        pullRequest: Type.Optional(
          Type.Object(
            {
              repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
              baseBranch: Type.Ref("common.schema.json#/$defs/branchName"),
              headBranch: Type.Ref("common.schema.json#/$defs/branchName"),
              headCommitSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
            },
            { additionalProperties: false },
          ),
        ),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("tracker-write-applied"),
        trackerRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("pr-merge-applied"),
        mergeCommitSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        mergedHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("launch-started"),
        workerRunId: Type.Ref("common.schema.json#/$defs/idToken"),
        startedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("launch-exited"),
        workerRunId: Type.Ref("common.schema.json#/$defs/idToken"),
        exitCode: Type.Integer({ minimum: 0, maximum: 255 }),
        zeroLiveProcesses: Type.Literal(true),
        exitedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        reviewPageResult: Type.Optional(Type.Ref("#/$defs/reviewPageResult")),
      },
      { additionalProperties: false },
    ),
  ]),
  refusalProof: Type.Object(
    {
      kind: Type.Enum(
        [
          "git-lease-rejected",
          "forge-http-rejected",
          "tracker-http-rejected",
          "launch-spawn-failed",
        ],
        { type: "string" },
      ),
      httpStatus: Type.Optional(Type.Integer({ minimum: 400, maximum: 499 })),
      observedHeadSha: Type.Optional(
        Type.Ref("common.schema.json#/$defs/gitSha40"),
      ),
      refusedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      reason: Type.String({ minLength: 1, maxLength: 256 }),
    },
    { additionalProperties: false },
  ),
  localBurnAttestation: Type.Object(
    {
      kind: Type.Literal("local-burn-attestation"),
      instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
      hostId: Type.Ref("common.schema.json#/$defs/hex128"),
      incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
      reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
      invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
      baseAnchorSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      baseAnchorDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      anchoredTipSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      anchoredTipDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      journalSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
      journalPrevDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      checkpointKind: Type.Enum(["hub-highwater", "os-monotonic-counter"], {
        type: "string",
      }),
      checkpointSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      checkpointTipDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      chainProof: Type.Array(Type.Ref("#/$defs/journalChainEntry"), {
        minItems: 1,
        maxItems: 256,
      }),
      burnedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      signature: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
    },
    { additionalProperties: false },
  ),
  runtimeFenceProof: Type.Object(
    {
      kind: Type.Literal("runtime-fence"),
      previousIncarnation: Type.Ref("common.schema.json#/$defs/idToken"),
      currentIncarnation: Type.Ref("common.schema.json#/$defs/idToken"),
      workerRunId: Type.Ref("common.schema.json#/$defs/idToken"),
      runtimeHandleId: Type.Ref("common.schema.json#/$defs/subjectId"),
      fenceKind: Type.Enum(
        ["cgroup-exited", "job-object-closed", "process-group-terminated"],
        { type: "string" },
      ),
      observedProcesses: Type.Integer({ minimum: 0, maximum: 0 }),
      terminalExitObservedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      checkedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    },
    { additionalProperties: false },
  ),
  destinationFencedProof: Type.Object(
    {
      kind: Type.Literal("destination-fenced-guarantee"),
      fenceKind: Type.Enum(
        [
          "destination-token-revoked",
          "pr-closed-before-push",
          "branch-deleted-and-protected",
        ],
        { type: "string" },
      ),
      hubVerifiedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      hubVerificationDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
    },
    { additionalProperties: false },
  ),
  effectReconcileRequest: Type.Object(
    {
      kind: Type.Literal("effect.reconcile"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
            invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
            resolution: Type.Literal("confirmed-applied"),
            appliedProof: Type.Ref("#/$defs/appliedProof"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
            invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
            resolution: Type.Literal("definite-refusal"),
            refusalProof: Type.Ref("#/$defs/refusalProof"),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
            invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
            resolution: Type.Literal("confirmed-absent"),
            absenceEvidence: OneOf([
              Type.Ref("#/$defs/localBurnAttestation"),
              Type.Ref("#/$defs/runtimeFenceProof"),
              Type.Ref("#/$defs/destinationFencedProof"),
            ]),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  effectReconciledReply: Type.Object(
    {
      kind: Type.Literal("effect.reconciled"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
          state: Type.Enum(
            [
              "running",
              "settled",
              "confirmed-applied",
              "definite-refusal",
              "confirmed-absent",
            ],
            { type: "string" },
          ),
          exclusivityReleased: Type.Boolean(),
          lastAnchoredJournalSeq: Type.Optional(
            Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          ),
          lastAnchoredTipDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectEscalateRequest: Type.Object(
    {
      kind: Type.Literal("effect.escalate"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
          reason: Type.Enum(
            [
              "crash-after-handoff",
              "ambiguous-network-timeout",
              "post-merge-mismatch",
              "local-journal-corrupt",
            ],
            { type: "string" },
          ),
          observedStateSummary: Type.String({ minLength: 1, maxLength: 512 }),
          escalatedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  effectEscalateReply: Type.Object(
    {
      kind: Type.Literal("effect.escalated"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          reservationId: Type.Ref("common.schema.json#/$defs/hex128"),
          invocationId: Type.Ref("common.schema.json#/$defs/hex128"),
          inboxItemId: Type.Ref("common.schema.json#/$defs/subjectId"),
          exclusivityHeld: Type.Literal(true),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
};
