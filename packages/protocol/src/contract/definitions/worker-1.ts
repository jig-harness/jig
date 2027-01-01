// Scope: the worker definitions of the hosted hub contract, part 1 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/worker.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";

export const workerPart1 = {
  snapshotDelivery: Type.Object(
    {
      mode: Type.Enum(["file-ref", "inline-summary"], { type: "string" }),
      snapshotDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      snapshotRef: Type.String({ minLength: 1, maxLength: 256 }),
    },
    { additionalProperties: false },
  ),
  executionSpec: Type.Object(
    {
      workspaceRef: Type.String({ minLength: 1, maxLength: 256 }),
      outputDir: Type.Ref("common.schema.json#/$defs/relativePath"),
      procedure: Type.Ref("common.schema.json#/$defs/subjectId"),
      model: Type.String({ minLength: 1, maxLength: 128 }),
      effort: Type.Optional(
        Type.Enum(["low", "medium", "high", "max"], { type: "string" }),
      ),
      deadlineAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    },
    { additionalProperties: false },
  ),
  artifactRef: Type.Object(
    {
      artifactId: Type.Ref("common.schema.json#/$defs/idToken"),
      kind: Type.Ref("common.schema.json#/$defs/artifactKind"),
      relativePath: Type.Ref("common.schema.json#/$defs/relativePath"),
      digest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      sizeBytes: Type.Integer({ minimum: 0, maximum: 67108864 }),
    },
    { additionalProperties: false },
  ),
  contextMount: Type.Object(
    {
      bundleId: Type.Ref("common.schema.json#/$defs/idToken"),
      commitSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      mountPath: Type.String({ minLength: 1, maxLength: 256 }),
      readOnly: Type.Literal(true),
      role: Type.Ref("common.schema.json#/$defs/contextBundleRole"),
    },
    { additionalProperties: false },
  ),
  approvedConnector: Type.Object(
    {
      connectorId: Type.Ref("common.schema.json#/$defs/connectorProfileId"),
      transport: Type.Enum(["unix-socket", "loopback-http"], {
        type: "string",
      }),
      endpointRef: Type.String({ minLength: 1, maxLength: 256 }),
      readOnly: Type.Literal(true),
    },
    { additionalProperties: false },
  ),
  workerUsage: Type.Ref("common.schema.json#/$defs/usageMetrics"),
  harnessHandshakeRequest: Type.Object(
    {
      kind: Type.Literal("harness.handshake"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          expectedManifestDigest: Type.Ref(
            "common.schema.json#/$defs/sha256Digest",
          ),
          expectedPackageDigest: Type.Ref(
            "common.schema.json#/$defs/sha256Digest",
          ),
          protocolVersion: Type.Ref("common.schema.json#/$defs/posSeq"),
          managedMode: Type.Boolean(),
          questions: Type.Optional(Type.Literal(true)),
          followupQuestions: Type.Optional(Type.Literal(true)),
          authorTrust: Type.Optional(Type.Literal(true)),
          testPostgres: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  harnessHandshakeReply: Type.Object(
    {
      kind: Type.Literal("harness.handshake"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          harnessDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          protocolVersion: Type.Ref("common.schema.json#/$defs/posSeq"),
          supportedWorkflows: Type.Array(
            Type.Enum(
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
            { minItems: 1, maxItems: 16 },
          ),
          ready: Type.Boolean(),
          questions: Type.Optional(Type.Literal(true)),
          followupQuestions: Type.Optional(Type.Literal(true)),
          authorTrust: Type.Optional(Type.Literal(true)),
          testPostgres: Type.Optional(Type.Literal(true)),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  pickupExecuteOrder: Type.Object(
    {
      kind: Type.Literal("pickup.execute"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
          subjects: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
              minItems: 1,
              maxItems: 50,
            }),
          ),
          baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          testPostgres: Type.Optional(
            Type.Ref("common.schema.json#/$defs/testPostgres"),
          ),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
          mayAsk: Type.Optional(Type.Literal(true)),
          answers: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/answeredQuestion"), {
              minItems: 1,
              maxItems: 2,
            }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  pickupProposedReply: Type.Object(
    {
      kind: Type.Literal("pickup.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          proposedBranch: Type.Ref("common.schema.json#/$defs/branchName"),
          patchDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  pickupAskedReply: Type.Object(
    {
      kind: Type.Literal("pickup.asked"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          question: Type.Ref("common.schema.json#/$defs/parkedDecision"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  conflictResolveOrder: Type.Object(
    {
      kind: Type.Literal("conflict.resolve"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          branch: Type.Ref("common.schema.json#/$defs/branchName"),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  conflictProposedReply: Type.Object(
    {
      kind: Type.Literal("conflict.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          expectedHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          patchDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          checksPassed: Type.Boolean(),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  reviewRespondOrder: Type.Object(
    {
      kind: Type.Literal("review.respond"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          reviewPage: Type.Optional(
            Type.Ref("common.schema.json#/$defs/reviewPage"),
          ),
          threadsInSnapshot: Type.Optional(Type.Boolean()),
          threads: Type.Array(
            Type.Object(
              {
                threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
                threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
              },
              { additionalProperties: false },
            ),
            { minItems: 0, maxItems: 50 },
          ),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  reviewProposedReply: Type.Object(
    {
      kind: Type.Literal("review.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          patchDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          reviewPage: Type.Optional(
            Type.Ref("common.schema.json#/$defs/reviewPage"),
          ),
          summaryOutcomes: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  sourceKind: Type.Enum(["review-body", "summary-comment"], {
                    type: "string",
                  }),
                  sourceId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  sourceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
                  findingId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  disposition: Type.Enum(["fixed", "deferred", "needs-human"], {
                    type: "string",
                  }),
                },
                { additionalProperties: false },
              ),
              { minItems: 1, maxItems: 200 },
            ),
          ),
          threadOutcomes: Type.Array(
            Type.Object(
              {
                threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
                threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
                disposition: Type.Enum(
                  ["fixed", "replied", "deferred", "needs-human", "rejected"],
                  { type: "string" },
                ),
              },
              { additionalProperties: false },
            ),
            { minItems: 0, maxItems: 200 },
          ),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ciRepairOrder: Type.Object(
    {
      kind: Type.Literal("ci.repair"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          branch: Type.Ref("common.schema.json#/$defs/branchName"),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          failedChecks: Type.Array(
            Type.String({ minLength: 1, maxLength: 128 }),
            { minItems: 1, maxItems: 64 },
          ),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ciProposedReply: Type.Object(
    {
      kind: Type.Literal("ci.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          expectedHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          patchDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          localChecksPassed: Type.Boolean(),
          unrelatedChecks: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
              maxItems: 64,
            }),
          ),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  followupExecuteOrder: Type.Object(
    {
      kind: Type.Literal("followup.execute"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          mergeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          owedArms: Type.Array(
            Type.Ref("common.schema.json#/$defs/subjectId"),
            { minItems: 1, maxItems: 16 },
          ),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
          mayAsk: Type.Optional(Type.Literal(true)),
          answers: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/answeredQuestion"), {
              minItems: 1,
              maxItems: 2,
            }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  followupProposedReply: Type.Object(
    {
      kind: Type.Literal("followup.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          mergeSha: Type.Optional(
            Type.Ref("common.schema.json#/$defs/gitSha40"),
          ),
          settledArms: Type.Array(
            Type.Ref("common.schema.json#/$defs/subjectId"),
            { minItems: 1, maxItems: 16 },
          ),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  followupAskedReply: Type.Object(
    {
      kind: Type.Literal("followup.asked"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          question: Type.Ref("common.schema.json#/$defs/parkedDecision"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ownerDutyOrder: Type.Object(
    {
      kind: Type.Literal("owner.duty"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          dutyKind: Type.Ref("common.schema.json#/$defs/dutyKind"),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
          execution: Type.Ref("#/$defs/executionSpec"),
          publicationMode: Type.Literal("proposal-only"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
          contextMounts: Type.Optional(
            Type.Array(Type.Ref("#/$defs/contextMount"), { maxItems: 32 }),
          ),
          approvedConnectors: Type.Optional(
            Type.Array(Type.Ref("#/$defs/approvedConnector"), { maxItems: 32 }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  ownerDutyProposedReply: Type.Object(
    {
      kind: Type.Literal("owner.duty.proposed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          dutyKind: Type.Ref("common.schema.json#/$defs/dutyKind"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          artifacts: Type.Array(Type.Ref("#/$defs/artifactRef"), {
            minItems: 1,
            maxItems: 32,
          }),
          usage: Type.Ref("#/$defs/workerUsage"),
          learningSignals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/learningSignal"), {
              maxItems: 20,
            }),
          ),
          summary: Type.String({ minLength: 1, maxLength: 1024 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workerRefusedReply: Type.Object(
    {
      kind: Type.Literal("worker.refused"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          code: Type.Ref("common.schema.json#/$defs/errorCode"),
          reason: Type.String({ minLength: 1, maxLength: 512 }),
          resetsAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
          toolUnavailable: Type.Optional(Type.Literal(true)),
          installationTool: Type.Optional(
            Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workerEvidenceRefreshRequest: Type.Object(
    {
      kind: Type.Literal("worker.evidence.refresh"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          knownEvidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workerEvidenceUpdatedReply: Type.Object(
    {
      kind: Type.Literal("worker.evidence.updated"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          snapshot: Type.Ref("#/$defs/snapshotDelivery"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workerEvidenceSupersededReply: Type.Object(
    {
      kind: Type.Literal("worker.evidence.superseded"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          currentEvidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          reason: Type.String({ minLength: 1, maxLength: 256 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workerCancelNotice: Type.Object(
    {
      kind: Type.Literal("worker.cancel"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          reason: Type.Enum(
            [
              "work-stopped",
              "lease-lost",
              "lease-expired",
              "quarantine-active",
              "host-shutdown",
              "superseded",
              "deadline",
              "grant-stale",
            ],
            { type: "string" },
          ),
          cleanupDeadlineAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  reviewReplyArtifactContent: Type.Object(
    {
      replies: Type.Array(
        Type.Object(
          {
            threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
            threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            body: Type.String({ minLength: 1, maxLength: 16384 }),
            resolve: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 200 },
      ),
    },
    { additionalProperties: false },
  ),
  prDraftArtifactContent: Type.Object(
    {
      title: Type.String({ minLength: 1, maxLength: 256 }),
      body: Type.String({ minLength: 1, maxLength: 65536 }),
      draft: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  followupVerdictArtifactContent: Type.Object(
    {
      mergeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      settledArms: Type.Array(
        Type.Object(
          {
            armId: Type.Ref("common.schema.json#/$defs/subjectId"),
            status: Type.Enum(["settled", "skipped", "blocked"], {
              type: "string",
            }),
            evidenceDigest: Type.Optional(
              Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 16 },
      ),
      summary: Type.String({ minLength: 1, maxLength: 4096 }),
    },
    { additionalProperties: false },
  ),
  trackerUpdateArtifactContent: Type.Object(
    {
      updates: Type.Array(
        OneOf([
          Type.Object(
            {
              sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
              itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
              action: Type.Literal("assign"),
              assignee: Type.Ref("common.schema.json#/$defs/nullableString"),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
              itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
              action: Type.Literal("state-transition"),
              state: Type.String({ minLength: 1, maxLength: 64 }),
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
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
              itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
              action: Type.Literal("comment"),
              comment: Type.String({ minLength: 1, maxLength: 16384 }),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
              itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
              action: Type.Literal("create-followup"),
              title: Type.String({ minLength: 1, maxLength: 256 }),
              comment: Type.Optional(
                Type.String({ minLength: 1, maxLength: 16384 }),
              ),
              assignee: Type.Optional(
                Type.Ref("common.schema.json#/$defs/nullableString"),
              ),
              labels: Type.Optional(
                Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
                  maxItems: 64,
                }),
              ),
            },
            { additionalProperties: false },
          ),
        ]),
        { minItems: 1, maxItems: 50 },
      ),
    },
    { additionalProperties: false },
  ),
};
