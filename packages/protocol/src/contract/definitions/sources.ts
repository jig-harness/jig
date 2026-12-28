// Scope: the sources definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/sources.schema.json.
import { Type } from "typebox";
import { AssigneeNames, type ContractDocument, OneOf } from "../portable.ts";

export const sources: ContractDocument = {
  file: "sources.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/sources.schema.json",
  title:
    "Hosted Hub Protocol Boundary 2: Source Observations and Inventory Baseline",
  definitions: {
    deliveryHistory: Type.Object(
      {
        coverage: Type.Enum(["complete", "partial", "unknown"], {
          type: "string",
        }),
        events: Type.Array(
          OneOf([
            Type.Ref("#/$defs/workflowTransition"),
            Type.Ref("#/$defs/scopeRevision"),
          ]),
          { minItems: 1, maxItems: 64 },
        ),
      },
      { additionalProperties: false },
    ),
    workflowTransition: Type.Object(
      {
        eventId: Type.Ref("common.schema.json#/$defs/subjectId"),
        revision: Type.Ref("common.schema.json#/$defs/posSeq"),
        occurredAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        eventKind: Type.Literal("workflow"),
        state: Type.String({ minLength: 1, maxLength: 64 }),
      },
      { additionalProperties: false },
    ),
    scopeRevision: Type.Object(
      {
        eventId: Type.Ref("common.schema.json#/$defs/subjectId"),
        revision: Type.Ref("common.schema.json#/$defs/posSeq"),
        occurredAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        eventKind: Type.Literal("scope"),
        criteriaDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
        requiredPulls: Type.Array(
          Type.Object(
            {
              forgeId: Type.Ref("common.schema.json#/$defs/subjectId"),
              repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
              prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
            },
            { additionalProperties: false },
          ),
          { minItems: 0, maxItems: 64, uniqueItems: true },
        ),
        actor: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
      },
      { additionalProperties: false },
    ),
    landedChange: Type.Object(
      {
        eventId: Type.Ref("common.schema.json#/$defs/subjectId"),
        revision: Type.Ref("common.schema.json#/$defs/posSeq"),
        occurredAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        beforeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        afterSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      },
      { additionalProperties: false },
    ),
    trackerObservation: Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        namespace: Type.Optional(
          Type.Ref("common.schema.json#/$defs/subjectId"),
        ),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        issueKey: Type.Optional(
          Type.Ref("common.schema.json#/$defs/subjectId"),
        ),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
        sourceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        state: Type.String({ minLength: 1, maxLength: 64 }),
        workflowState: Type.Optional(
          Type.Ref("common.schema.json#/$defs/workflowState"),
        ),
        epicId: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
        ),
        parentIssueId: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
        ),
        parentIssueRef: Type.Optional(
          Type.Ref("common.schema.json#/$defs/issueDependencyRef"),
        ),
        blockedBy: Type.Optional(
          Type.Array(Type.Ref("common.schema.json#/$defs/issueDependencyRef"), {
            maxItems: 64,
          }),
        ),
        closedAtMs: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
        ),
        assignee: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableString"),
        ),
        assignees: Type.Optional(AssigneeNames),
        assigneeId: Type.Optional(
          Type.Ref("common.schema.json#/$defs/nullableString"),
        ),
        priority: Type.Optional(
          OneOf([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()]),
        ),
        issueLabels: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
            maxItems: 64,
          }),
        ),
        deliveryHistory: Type.Optional(Type.Ref("#/$defs/deliveryHistory")),
        actorAttribution: Type.Optional(
          Type.Ref("common.schema.json#/$defs/actorAttribution"),
        ),
      },
      { additionalProperties: false },
    ),
    trackerObservedRequest: Type.Object(
      {
        kind: Type.Literal("tracker.observed"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            observations: Type.Array(Type.Ref("#/$defs/trackerObservation"), {
              minItems: 1,
              maxItems: 100,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    forgeObservation: Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
        prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
        sourceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        mergeableState: Type.Enum(
          ["clean", "dirty", "blocked", "behind", "unknown"],
          { type: "string" },
        ),
        state: Type.Optional(
          Type.Enum(["open", "merged", "closed"], { type: "string" }),
        ),
        unresolvedThreadCount: Type.Integer({ minimum: 0, maximum: 1000 }),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
        author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        assignees: Type.Optional(AssigneeNames),
        requestedReviewers: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
            maxItems: 64,
          }),
        ),
        isDraft: Type.Optional(Type.Boolean()),
        commentCount: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 100000 }),
        ),
        additions: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 10000000 }),
        ),
        deletions: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 10000000 }),
        ),
        changedFiles: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 100000 }),
        ),
        pullLabels: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
            maxItems: 64,
          }),
        ),
        requiredChecksPassed: Type.Optional(Type.Boolean()),
        approvalEvidence: Type.Optional(
          Type.Ref("common.schema.json#/$defs/approvalEvidence"),
        ),
        landed: Type.Optional(Type.Ref("#/$defs/landedChange")),
        actorAttribution: Type.Optional(
          Type.Ref("common.schema.json#/$defs/actorAttribution"),
        ),
      },
      { additionalProperties: false },
    ),
    forgeObservedRequest: Type.Object(
      {
        kind: Type.Literal("forge.observed"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            observations: Type.Array(Type.Ref("#/$defs/forgeObservation"), {
              minItems: 1,
              maxItems: 50,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    ciObservation: Type.Object(
      {
        sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
        repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
        provider: Type.Ref("common.schema.json#/$defs/ciProvider"),
        runId: Type.Ref("common.schema.json#/$defs/idToken"),
        runAttempt: Type.Ref("common.schema.json#/$defs/posSeq"),
        headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        checkName: Type.String({ minLength: 1, maxLength: 128 }),
        sourceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        status: Type.Enum(
          ["queued", "running", "passed", "failed", "cancelled"],
          { type: "string" },
        ),
        conclusionUrl: Type.Optional(
          Type.String({ minLength: 8, maxLength: 512 }),
        ),
      },
      { additionalProperties: false },
    ),
    ciObservedRequest: Type.Object(
      {
        kind: Type.Literal("ci.observed"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            observations: Type.Array(Type.Ref("#/$defs/ciObservation"), {
              minItems: 1,
              maxItems: 100,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    intakeInventoryStartRequest: Type.Object(
      {
        kind: Type.Literal("intake.inventory.start"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
            scope: Type.Ref("common.schema.json#/$defs/subjectId"),
            factFamily: Type.Enum(["tracker", "forge", "ci"], {
              type: "string",
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    intakeInventoryBoundaryReply: Type.Object(
      {
        kind: Type.Literal("intake.inventory.boundary"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            scanBoundaryId: Type.Ref("common.schema.json#/$defs/hex128"),
            sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
            scope: Type.Ref("common.schema.json#/$defs/subjectId"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            baselineEvidenceRevision: Type.Ref(
              "common.schema.json#/$defs/posSeq",
            ),
            issuedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            maxPageItems: Type.Integer({ minimum: 1, maximum: 500 }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    intakeInventorySubmitRequest: Type.Object(
      {
        kind: Type.Literal("intake.inventory.submit"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: OneOf([
          Type.Object(
            {
              idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
              scanBoundaryId: Type.Ref("common.schema.json#/$defs/hex128"),
              grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
              pageSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
              totalPages: Type.Optional(
                Type.Ref("common.schema.json#/$defs/posSeq"),
              ),
              complete: Type.Boolean(),
              consistencyMode: Type.Literal("individually-confirmed"),
              presentIds: Type.Array(
                Type.Ref("common.schema.json#/$defs/subjectId"),
                { maxItems: 500 },
              ),
              snapshotToken: Type.Ref("common.schema.json#/$defs/idToken"),
              candidateDeletions: Type.Optional(
                Type.Array(
                  Type.Object(
                    {
                      subjectId: Type.Ref(
                        "common.schema.json#/$defs/subjectId",
                      ),
                      lastKnownSourceRevision: Type.Ref(
                        "common.schema.json#/$defs/posSeq",
                      ),
                      observedAbsentAtMs: Type.Ref(
                        "common.schema.json#/$defs/epochMs",
                      ),
                      scanBoundaryId: Type.Ref(
                        "common.schema.json#/$defs/hex128",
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
          Type.Object(
            {
              idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
              scanBoundaryId: Type.Ref("common.schema.json#/$defs/hex128"),
              grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
              pageSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
              totalPages: Type.Optional(
                Type.Ref("common.schema.json#/$defs/posSeq"),
              ),
              complete: Type.Boolean(),
              consistencyMode: Type.Literal("consistent-snapshot"),
              presentIds: Type.Array(
                Type.Ref("common.schema.json#/$defs/subjectId"),
                { maxItems: 500 },
              ),
              snapshotToken: Type.Ref("common.schema.json#/$defs/idToken"),
              providerSnapshotAttestation: Type.Optional(
                Type.Object(
                  {
                    providerId: Type.Ref("common.schema.json#/$defs/subjectId"),
                    sourceInstanceId: Type.Ref(
                      "common.schema.json#/$defs/subjectId",
                    ),
                    scope: Type.Ref("common.schema.json#/$defs/subjectId"),
                    scanBoundaryId: Type.Ref(
                      "common.schema.json#/$defs/hex128",
                    ),
                    baselineEvidenceRevision: Type.Ref(
                      "common.schema.json#/$defs/posSeq",
                    ),
                    pageChainDigest: Type.Ref(
                      "common.schema.json#/$defs/sha256Digest",
                    ),
                    totalPages: Type.Ref("common.schema.json#/$defs/posSeq"),
                    completenessScope: Type.Literal("full-scope-complete"),
                    generatedAtMs: Type.Ref(
                      "common.schema.json#/$defs/epochMs",
                    ),
                    providerSignature: Type.Ref(
                      "common.schema.json#/$defs/base64UrlToken",
                    ),
                  },
                  { additionalProperties: false },
                ),
              ),
            },
            { additionalProperties: false },
          ),
        ]),
      },
      { additionalProperties: false },
    ),
    intakeAcceptedReply: Type.Object(
      {
        kind: Type.Literal("intake.accepted"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            acceptedCount: Type.Integer({ minimum: 0, maximum: 500 }),
            ignoredStaleCount: Type.Integer({ minimum: 0, maximum: 500 }),
            assignedEvidenceRevisions: Type.Array(
              Type.Object(
                {
                  subjectId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  evidenceRevision: Type.Ref(
                    "common.schema.json#/$defs/posSeq",
                  ),
                },
                { additionalProperties: false },
              ),
              { maxItems: 500 },
            ),
            recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  },
};
