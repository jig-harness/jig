// Scope: the viewer definitions of the hosted hub contract, part 1 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/viewer.schema.json.
import { type TProperties, Type } from "typebox";
import { BoundedCode, OneOf, OpaqueMap } from "../portable.ts";

/** A host reports the three slot counts together. */
function capacityEntry(properties: TProperties) {
  const count = Type.Integer({ minimum: 0, maximum: 200 });
  return OneOf(
    [count, Type.Null()].map((slots) =>
      Type.Object(
        {
          ...properties,
          limitedBy: Type.Optional(BoundedCode),
          totalSlots: slots,
          usedSlots: slots,
          availableSlots: slots,
        },
        { additionalProperties: false },
      ),
    ),
  );
}

export const viewerPart1 = {
  viewerMergeTarget: Type.Object(
    {
      forgeId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
      pullId: Type.Ref("common.schema.json#/$defs/subjectId"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseRef: Type.Ref("common.schema.json#/$defs/branchName"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
    },
    { additionalProperties: false },
  ),
  viewerDecision: Type.Object(
    {
      occurrenceId: Type.Ref("common.schema.json#/$defs/subjectId"),
      questionDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
      receiver: Type.String({ minLength: 1, maxLength: 512 }),
      destination: OneOf([
        Type.Object(
          {
            kind: Type.Literal("pull"),
            forgeId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
            pullId: Type.Ref("common.schema.json#/$defs/subjectId"),
            prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            kind: Type.Literal("issue"),
            issueRef: Type.Ref("common.schema.json#/$defs/issueDependencyRef"),
          },
          { additionalProperties: false },
        ),
      ]),
      key: Type.Ref("common.schema.json#/$defs/idToken"),
      framingDigest: Type.String({
        minLength: 12,
        maxLength: 12,
        pattern: "^[a-f0-9]{12}$",
      }),
      framing: Type.Object(
        {
          schema: Type.Literal("parked-decision/v1"),
          class: Type.String({ minLength: 1, maxLength: 8192 }),
          call: Type.Object(
            {
              id: Type.String({
                minLength: 1,
                maxLength: 8,
                pattern: "^[A-Za-z0-9]+$",
              }),
              question: Type.String({ minLength: 1, maxLength: 8192 }),
              options: Type.Array(
                Type.Object(
                  {
                    id: Type.String({
                      minLength: 1,
                      maxLength: 8,
                      pattern: "^[A-Za-z0-9]+$",
                    }),
                    name: Type.String({ minLength: 1, maxLength: 8192 }),
                    summary: Type.String({ minLength: 1, maxLength: 8192 }),
                    pay: Type.Array(
                      Type.String({ minLength: 1, maxLength: 8192 }),
                      { minItems: 1, maxItems: 8192 },
                    ),
                    tag: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 8192 }),
                    ),
                    keep: Type.Optional(
                      Type.Array(
                        Type.String({ minLength: 1, maxLength: 8192 }),
                        { maxItems: 8192 },
                      ),
                    ),
                    rightWhen: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 8192 }),
                    ),
                    obligation: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 8192 }),
                    ),
                    next: Type.Optional(
                      OneOf([
                        Type.Literal("pass"),
                        Type.Literal("hold"),
                        Type.Literal("person"),
                      ]),
                    ),
                    reversible: Type.Optional(Type.Boolean()),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 2, maxItems: 8192 },
              ),
              recommended: Type.String({
                minLength: 1,
                maxLength: 8,
                pattern: "^[A-Za-z0-9]+$",
              }),
              why: Type.String({ minLength: 1, maxLength: 8192 }),
            },
            { additionalProperties: false },
          ),
          steps: Type.Array(Type.String({ minLength: 1, maxLength: 8192 }), {
            maxItems: 8192,
          }),
          alreadyDone: Type.String({ minLength: 1, maxLength: 8192 }),
          facts: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  text: Type.String({ minLength: 1, maxLength: 8192 }),
                  source: Type.String({ minLength: 1, maxLength: 8192 }),
                },
                { additionalProperties: false },
              ),
              { maxItems: 8192 },
            ),
          ),
          interplay: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  from: Type.String({ minLength: 1, maxLength: 8192 }),
                  to: Type.String({ minLength: 1, maxLength: 8192 }),
                  text: Type.String({ minLength: 1, maxLength: 8192 }),
                },
                { additionalProperties: false },
              ),
              { maxItems: 8192 },
            ),
          ),
          sheet: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  linkedIssueSummary: Type.Object(
    {
      trackerInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
      namespace: Type.Ref("common.schema.json#/$defs/subjectId"),
      issueId: Type.Ref("common.schema.json#/$defs/subjectId"),
      issueKey: Type.Ref("common.schema.json#/$defs/subjectId"),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
      workflowState: Type.Optional(
        Type.Ref("common.schema.json#/$defs/workflowState"),
      ),
      epicId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
      ),
      parentIssueId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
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
      labels: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          maxItems: 64,
        }),
      ),
      linkSource: Type.Ref("common.schema.json#/$defs/linkSource"),
    },
    { additionalProperties: false },
  ),
  viewerApproval: Type.Object(
    {
      target: Type.Ref("#/$defs/viewerMergeTarget"),
      sourceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      expiresAtMs: Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
      coverage: Type.Ref("common.schema.json#/$defs/approvalCoverage"),
      forgeDecision: Type.Ref("common.schema.json#/$defs/forgeDecision"),
      jigRequirement: Type.Enum(["satisfied", "pending", "none", "unknown"], {
        type: "string",
      }),
      jigReason: Type.Enum(
        ["review-witness", "author", "both", "none", "unknown"],
        { type: "string" },
      ),
      humanHeadApproval: Type.Enum(["present", "missing", "unknown"], {
        type: "string",
      }),
      blockersComplete: Type.Boolean(),
      approvalWait: Type.Enum(
        ["only-blocker", "concurrent", "none", "unknown"],
        { type: "string" },
      ),
    },
    { additionalProperties: false },
  ),
  linkedPullSummary: Type.Object(
    {
      forgeId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
      pullId: Type.Ref("common.schema.json#/$defs/subjectId"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseRef: Type.Ref("common.schema.json#/$defs/branchName"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
      state: Type.Enum(["draft", "open", "merged", "closed"], {
        type: "string",
      }),
      isDraft: Type.Optional(Type.Boolean()),
      author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      mergeTarget: Type.Optional(Type.Ref("#/$defs/viewerMergeTarget")),
      approval: Type.Optional(Type.Ref("#/$defs/viewerApproval")),
      requestedReviewers: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          maxItems: 64,
        }),
      ),
      ciStatus: Type.Optional(
        Type.Enum(
          ["queued", "running", "passed", "failed", "cancelled", "unknown"],
          { type: "string" },
        ),
      ),
      mergeableState: Type.Optional(
        Type.Enum(["clean", "dirty", "blocked", "behind", "unknown"], {
          type: "string",
        }),
      ),
      commentCount: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 100000 }),
      ),
      unresolvedThreadCount: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 1000 }),
      ),
      additions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000000 })),
      deletions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000000 })),
      changedFiles: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 100000 }),
      ),
      labels: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          maxItems: 64,
        }),
      ),
      linkSource: Type.Ref("common.schema.json#/$defs/linkSource"),
    },
    { additionalProperties: false },
  ),
  viewerRowUpdate: Type.Object(
    {
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
      hostId: Type.Optional(
        OneOf([Type.Ref("common.schema.json#/$defs/hex128"), Type.Null()]),
      ),
      prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99999999 })),
      issueKey: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      url: Type.Optional(Type.String({ minLength: 8, maxLength: 512 })),
      state: Type.Enum(
        [
          "queued",
          "running",
          "waiting",
          "ready-to-merge",
          "checking",
          "blocked",
          "stopped",
          "merged",
          "closed",
        ],
        { type: "string" },
      ),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      updatedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      agentStartedAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      agentEndedAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      approvalAskedAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      agentModel: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      repairRounds: Type.Optional(
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      ),
      priority: Type.Optional(
        OneOf([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()]),
      ),
      reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      checking: Type.Optional(Type.Boolean()),
      readinessExpiresAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
      ),
      mergeCommand: Type.Optional(
        OneOf([Type.String({ minLength: 1, maxLength: 512 }), Type.Null()]),
      ),
      epicId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
      ),
      parentIssueId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
      ),
      blockedBy: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/issueDependencyRef"), {
          maxItems: 64,
        }),
      ),
      workflowState: Type.Optional(
        Type.Ref("common.schema.json#/$defs/workflowState"),
      ),
      closedAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
      ),
      assignee: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableString"),
      ),
      author: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      approval: Type.Optional(Type.Ref("#/$defs/viewerApproval")),
      requestedReviewers: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          maxItems: 64,
        }),
      ),
      isDraft: Type.Optional(Type.Boolean()),
      issueLabels: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          maxItems: 64,
        }),
      ),
      pullLabels: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          maxItems: 64,
        }),
      ),
      commentCount: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 100000 }),
      ),
      unresolvedThreadCount: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 1000 }),
      ),
      mergeableState: Type.Optional(
        Type.Enum(["clean", "dirty", "blocked", "behind", "unknown"], {
          type: "string",
        }),
      ),
      ciStatus: Type.Optional(
        Type.Enum(
          ["queued", "running", "passed", "failed", "cancelled", "unknown"],
          { type: "string" },
        ),
      ),
      additions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000000 })),
      deletions: Type.Optional(Type.Integer({ minimum: 0, maximum: 10000000 })),
      changedFiles: Type.Optional(
        Type.Integer({ minimum: 0, maximum: 100000 }),
      ),
      driveState: Type.Optional(
        Type.Ref("common.schema.json#/$defs/driveState"),
      ),
      blockerKinds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/blockerKind"), {
          maxItems: 16,
        }),
      ),
      autoMergeUntilMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      mergeReadiness: Type.Optional(
        Type.Ref("common.schema.json#/$defs/mergeReadiness"),
      ),
      linkedIssues: Type.Optional(
        Type.Array(Type.Ref("#/$defs/linkedIssueSummary"), { maxItems: 64 }),
      ),
      linkedPulls: Type.Optional(
        Type.Array(Type.Ref("#/$defs/linkedPullSummary"), { maxItems: 64 }),
      ),
      issueRef: Type.Optional(
        Type.Ref("common.schema.json#/$defs/issueDependencyRef"),
      ),
      mergeTarget: Type.Optional(Type.Ref("#/$defs/viewerMergeTarget")),
    },
    { additionalProperties: false },
  ),
  viewerInboxItem: Type.Object(
    {
      inboxId: Type.Ref("common.schema.json#/$defs/subjectId"),
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
      occurrenceId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/subjectId"),
      ),
      questionDigest: Type.Optional(
        Type.Ref("common.schema.json#/$defs/sha256Digest"),
      ),
      category: Type.Enum(
        [
          "needs-decision",
          "escalated-effect",
          "review-ready",
          "merge-ready",
          "budget-exhausted",
        ],
        { type: "string" },
      ),
      summary: Type.String({ minLength: 1, maxLength: 256 }),
      createdAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      decision: Type.Optional(Type.Ref("#/$defs/viewerDecision")),
    },
    { additionalProperties: false },
  ),
  hostAccountWall: Type.Object(
    {
      provider: Type.String({ minLength: 1, maxLength: 64 }),
      state: Type.Enum(["ok", "approaching", "exhausted"], { type: "string" }),
      resetsAtMs: Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
    },
    { additionalProperties: false },
  ),
  hostCircuitBreakerState: Type.Object(
    {
      dependency: Type.Ref("common.schema.json#/$defs/subjectId"),
      state: Type.Enum(["closed", "half-open", "open"], { type: "string" }),
      opensUntilAtMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
      ),
    },
    { additionalProperties: false },
  ),
  hostMetrics24h: Type.Object(
    {
      completedAttempts: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      failedAttempts: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      abortedAttempts: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
      medianAttemptDurationMs: Type.Ref("common.schema.json#/$defs/durationMs"),
      slotUtilizationPct: Type.Number({ minimum: 0, maximum: 100 }),
      tokenSummary: Type.Optional(
        Type.Object(
          {
            inputTokens: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            outputTokens: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            cacheReadTokens: Type.Optional(
              Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            ),
            cacheWriteTokens: Type.Optional(
              Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            ),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  sharedHostCapacityEntry: capacityEntry({
    hostId: Type.Ref("common.schema.json#/$defs/hex128"),
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
    hostKind: Type.Literal("shared"),
    ownership: Type.Enum(["team", "fleet"], { type: "string" }),
    ownerPrincipalId: Type.Null(),
    status: Type.Enum(
      ["online", "degraded", "draining", "offline", "quarantined", "revoked"],
      { type: "string" },
    ),
    lastSeenAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
    packageSetStatus: Type.Enum(["compatible", "mismatch"], {
      type: "string",
    }),
    ownerLeaseRepos: Type.Array(
      Type.Ref("common.schema.json#/$defs/repoSlug"),
      { maxItems: 200 },
    ),
    activeAttemptCount: Type.Integer({ minimum: 0, maximum: 200 }),
    accountWalls: Type.Array(Type.Ref("#/$defs/hostAccountWall"), {
      maxItems: 32,
    }),
    circuitBreakerStates: Type.Array(
      Type.Ref("#/$defs/hostCircuitBreakerState"),
      { maxItems: 32 },
    ),
    unresolvedEffectCount: Type.Integer({ minimum: 0, maximum: 1000 }),
    metrics24h: Type.Optional(
      OneOf([Type.Ref("#/$defs/hostMetrics24h"), Type.Null()]),
    ),
  }),
  personalHostCapacityEntry: capacityEntry({
    hostId: Type.Ref("common.schema.json#/$defs/hex128"),
    displayName: Type.String({ minLength: 1, maxLength: 128 }),
    hostKind: Type.Literal("personal"),
    ownership: Type.Enum(["mine", "team", "fleet", "peer"], {
      type: "string",
    }),
    ownerPrincipalId: Type.Optional(
      Type.Ref("common.schema.json#/$defs/nullableSubjectId"),
    ),
    status: Type.Enum(
      ["online", "degraded", "draining", "offline", "quarantined", "revoked"],
      { type: "string" },
    ),
    lastSeenAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
    incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
    packageSetStatus: Type.Enum(["compatible", "mismatch"], {
      type: "string",
    }),
    ownerLeaseRepos: Type.Array(
      Type.Ref("common.schema.json#/$defs/repoSlug"),
      { maxItems: 200 },
    ),
    activeAttemptCount: Type.Integer({ minimum: 0, maximum: 200 }),
    accountWalls: Type.Array(Type.Ref("#/$defs/hostAccountWall"), {
      maxItems: 32,
    }),
    circuitBreakerStates: Type.Array(
      Type.Ref("#/$defs/hostCircuitBreakerState"),
      { maxItems: 32 },
    ),
    unresolvedEffectCount: Type.Integer({ minimum: 0, maximum: 1000 }),
    metrics24h: Type.Optional(
      OneOf([Type.Ref("#/$defs/hostMetrics24h"), Type.Null()]),
    ),
  }),
  hostCapacityEntry: OneOf([
    Type.Ref("#/$defs/sharedHostCapacityEntry"),
    Type.Ref("#/$defs/personalHostCapacityEntry"),
  ]),
  hostCapacityRequest: Type.Object(
    {
      kind: Type.Literal("host.capacity"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          pageCursor: Type.Optional(
            Type.Ref("common.schema.json#/$defs/cursorToken"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostCapacityReply: Type.Object(
    {
      kind: Type.Literal("host.capacity"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          items: Type.Array(Type.Ref("#/$defs/hostCapacityEntry"), {
            maxItems: 200,
          }),
          page: Type.Ref("common.schema.json#/$defs/pageInfo"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  viewerHealthSummary: Type.Object(
    {
      quarantineActive: Type.Boolean(),
      activeHosts: Type.Integer({ minimum: 0, maximum: 10000 }),
      hubCircuitBreakers: Type.Optional(
        Type.Ref("common.schema.json#/$defs/hubCircuitBreakers"),
      ),
      degradedSources: Type.Array(
        Type.Ref("common.schema.json#/$defs/subjectId"),
        { maxItems: 64 },
      ),
      tokenRenewals: Type.Optional(
        Type.Array(
          Type.Object(
            {
              ownerId: Type.Ref("common.schema.json#/$defs/subjectId"),
              owner: Type.String({ minLength: 1, maxLength: 128 }),
              state: OneOf([
                Type.Literal("ok"),
                Type.Literal("failed"),
                Type.Literal("stale"),
                Type.Literal("expired"),
              ]),
              checkedAtMs: Type.Ref(
                "common.schema.json#/$defs/nullableEpochMs",
              ),
              endsAtMs: Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
              reason: Type.Ref("common.schema.json#/$defs/nullableString"),
            },
            { additionalProperties: false },
          ),
          { maxItems: 64 },
        ),
      ),
      sourceBudgetWaits: Type.Optional(
        Type.Array(
          Type.Object(
            {
              ownerId: Type.Ref("common.schema.json#/$defs/subjectId"),
              repositoryId: Type.Ref(
                "common.schema.json#/$defs/nullableSubjectId",
              ),
              activity: OneOf([
                Type.Literal("background"),
                Type.Literal("priority"),
              ]),
              resource: OneOf([
                Type.Literal("hub"),
                Type.Literal("core"),
                Type.Literal("graphql"),
              ]),
              limit: OneOf([
                Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
                Type.Null(),
              ]),
              used: OneOf([
                Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
                Type.Null(),
              ]),
              retryAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            },
            { additionalProperties: false },
          ),
          { maxItems: 250 },
        ),
      ),
      escalatedEffects: Type.Integer({ minimum: 0, maximum: 10000 }),
      accounts: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/accountBudget"), {
          maxItems: 1000,
        }),
      ),
      capacityWaitUntilMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      hosts: Type.Optional(
        Type.Array(Type.Ref("#/$defs/hostCapacityEntry"), { maxItems: 200 }),
      ),
    },
    { additionalProperties: false },
  ),
  scopeInvalidation: Type.Object(
    {
      reason: Type.Enum(["scope-changed", "grant-narrowed", "cursor-expired"], {
        type: "string",
      }),
      removedRepositories: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
          maxItems: 500,
        }),
      ),
      removedHostIds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/hex128"), {
          maxItems: 500,
        }),
      ),
    },
    { additionalProperties: false },
  ),
  viewerHelloRequest: Type.Object(
    {
      kind: Type.Literal("viewer.hello"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          clientKind: Type.Enum(["browser", "cli", "mcp"], { type: "string" }),
          protocolVersions: Type.Array(
            Type.Ref("common.schema.json#/$defs/posSeq"),
            { minItems: 1, maxItems: 16 },
          ),
          packageDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  viewerHelloReply: Type.Object(
    {
      kind: Type.Literal("viewer.hello"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
          principalId: Type.Ref("common.schema.json#/$defs/subjectId"),
          principalKind: Type.Enum(["human", "service"], { type: "string" }),
          fleetScope: Type.Enum(["none", "owned", "team-scoped", "all"], {
            type: "string",
          }),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          capabilities: Type.Array(
            Type.Ref("common.schema.json#/$defs/viewerCapability"),
            { minItems: 1, maxItems: 8 },
          ),
          manifestDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          csrfToken: Type.Optional(
            Type.Ref("common.schema.json#/$defs/base64UrlToken"),
          ),
          githubPickupLabel: Type.Optional(
            Type.String({ minLength: 1, maxLength: 64 }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  viewerSnapshotRequest: Type.Object(
    {
      kind: Type.Literal("viewer.snapshot"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          views: Type.Array(
            Type.Enum(["work", "merge", "inbox", "health"], { type: "string" }),
            { minItems: 1, maxItems: 4 },
          ),
          repoFilter: Type.Optional(
            Type.Ref("common.schema.json#/$defs/repoSlug"),
          ),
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
  viewerSnapshotReply: Type.Object(
    {
      kind: Type.Literal("viewer.snapshot"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          cursor: Type.Ref("common.schema.json#/$defs/cursorToken"),
          page: Type.Ref("common.schema.json#/$defs/pageInfo"),
          streamSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          rows: Type.Array(Type.Ref("#/$defs/viewerRowUpdate"), {
            maxItems: 200,
          }),
          inbox: Type.Array(Type.Ref("#/$defs/viewerInboxItem"), {
            maxItems: 200,
          }),
          health: Type.Ref("#/$defs/viewerHealthSummary"),
          repoIcons: Type.Optional(
            OpaqueMap(Type.Ref("common.schema.json#/$defs/repoIconDataUrl"), {
              maxProperties: 500,
              propertyNames: { pattern: "^[a-z0-9._-]+/[a-z0-9._-]+$" },
            }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  viewerChangesRequest: Type.Object(
    {
      kind: Type.Literal("viewer.changes"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          cursor: Type.Ref("common.schema.json#/$defs/cursorToken"),
          waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 30000 })),
          batchId: Type.Optional(Type.Ref("common.schema.json#/$defs/hex128")),
          partIndex: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  viewerBatchReply: Type.Object(
    {
      kind: Type.Literal("viewer.batch"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          cursor: Type.Ref("common.schema.json#/$defs/nullableCursorToken"),
          batchId: Type.Optional(Type.Ref("common.schema.json#/$defs/hex128")),
          batchPart: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
          batchTotal: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
          streamSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          reset: Type.Optional(Type.Boolean()),
          updates: Type.Array(Type.Ref("#/$defs/viewerRowUpdate"), {
            maxItems: 200,
          }),
          removals: Type.Array(
            Type.Ref("common.schema.json#/$defs/subjectId"),
            { maxItems: 200 },
          ),
          inboxUpdates: Type.Optional(
            Type.Array(Type.Ref("#/$defs/viewerInboxItem"), { maxItems: 200 }),
          ),
          inboxRemovals: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
              maxItems: 200,
            }),
          ),
          healthDelta: Type.Optional(Type.Ref("#/$defs/viewerHealthSummary")),
          repoIcons: Type.Optional(
            OpaqueMap(Type.Ref("common.schema.json#/$defs/repoIconDataUrl"), {
              maxProperties: 500,
              propertyNames: { pattern: "^[a-z0-9._-]+/[a-z0-9._-]+$" },
            }),
          ),
          scopeInvalidation: Type.Optional(
            Type.Ref("#/$defs/scopeInvalidation"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  pullRefFilter: Type.Object(
    {
      repoId: Type.Optional(Type.Ref("common.schema.json#/$defs/repoSlug")),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
    },
    { additionalProperties: false },
  ),
  workListFilter: Type.Object(
    {
      repoIds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
          minItems: 1,
          maxItems: 100,
        }),
      ),
      hostIds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/hex128"), {
          minItems: 1,
          maxItems: 20,
        }),
      ),
      unclaimedOnly: Type.Optional(Type.Boolean()),
      issueKeys: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
          minItems: 1,
          maxItems: 100,
        }),
      ),
      pullRefs: Type.Optional(
        Type.Array(Type.Ref("#/$defs/pullRefFilter"), {
          minItems: 1,
          maxItems: 100,
        }),
      ),
      epicIds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
          minItems: 1,
          maxItems: 100,
        }),
      ),
      workflowStates: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/workflowState"), {
          minItems: 1,
          maxItems: 6,
        }),
      ),
      driveStates: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/driveState"), {
          minItems: 1,
          maxItems: 8,
        }),
      ),
      blockerKinds: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/blockerKind"), {
          minItems: 1,
          maxItems: 7,
        }),
      ),
      mergeReadiness: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/mergeReadiness"), {
          minItems: 1,
          maxItems: 3,
        }),
      ),
      includeRecentlyDone: Type.Optional(Type.Boolean()),
      assignees: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          minItems: 1,
          maxItems: 50,
        }),
      ),
      unassigned: Type.Optional(Type.Boolean()),
      authors: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          minItems: 1,
          maxItems: 50,
        }),
      ),
      requestedReviewers: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
          minItems: 1,
          maxItems: 50,
        }),
      ),
      isDraft: Type.Optional(Type.Boolean()),
      issueLabels: Type.Optional(
        Type.Ref("common.schema.json#/$defs/labelFilter"),
      ),
      pullLabels: Type.Optional(
        Type.Ref("common.schema.json#/$defs/labelFilter"),
      ),
      titleContains: Type.Optional(
        Type.String({ minLength: 1, maxLength: 128 }),
      ),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      updatedAfterMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      updatedBeforeMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
      closedAfterMs: Type.Optional(
        Type.Ref("common.schema.json#/$defs/epochMs"),
      ),
    },
    { additionalProperties: false },
  ),
};
