// Scope: the host definitions of the hosted hub contract, part 1 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/host.schema.json.
import { Type } from "typebox";
import { BoundedCode, OneOf } from "../portable.ts";
import { providerRouting } from "./provider-routing.ts";

export const hostPart1 = {
  ...providerRouting,
  testPostgresMajors: Type.Array(
    Type.Ref("common.schema.json#/$defs/postgresMajor"),
    {
      maxItems: 90,
      uniqueItems: true,
    },
  ),
  workOfferTarget: OneOf([
    Type.Object(
      {
        targetKind: Type.Literal("pickup"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        subjects: Type.Optional(
          Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
            minItems: 1,
            maxItems: 50,
          }),
        ),
        baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        testPostgres: Type.Optional(
          Type.Ref("common.schema.json#/$defs/testPostgres"),
        ),
        // Offers recorded by earlier Hubs have only the commit.
        baseBranch: Type.Optional(
          Type.Ref("common.schema.json#/$defs/branchName"),
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        targetKind: Type.Literal("pr-branch"),
        prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
        branch: Type.Ref("common.schema.json#/$defs/branchName"),
        headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        // Offers recorded by earlier Hubs have only the commit.
        baseBranch: Type.Optional(
          Type.Ref("common.schema.json#/$defs/branchName"),
        ),
        failedCheckCount: Type.Optional(
          Type.Integer({ minimum: 0, maximum: 64 }),
        ),
        // An owner handed the pull request over, so another line named its
        // branch. Sent only to a host that asks for such work in its feed.
        takenOver: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        targetKind: Type.Literal("followup"),
        prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
        mergeSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
        // Offers recorded by earlier Hubs have only the commit.
        baseBranch: Type.Optional(
          Type.Ref("common.schema.json#/$defs/branchName"),
        ),
        owedArms: Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
          minItems: 1,
          maxItems: 16,
        }),
        // The originating item for an outside tracker or a taken-over pull.
        issueWorkId: Type.Optional(
          Type.Ref("common.schema.json#/$defs/subjectId"),
        ),
        clearStateLabels: Type.Optional(Type.Literal(true)),
        pickupLabel: Type.Optional(
          Type.String({ minLength: 1, maxLength: 64 }),
        ),
        takenOver: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: false },
    ),
  ]),
  dutyNoticeTarget: Type.Object(
    {
      dutyKind: Type.Literal("notice"),
      noticeKey: Type.Ref("common.schema.json#/$defs/subjectId"),
      occurrenceId: Type.Ref("common.schema.json#/$defs/subjectId"),
      prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99999999 })),
      itemId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
    },
    { additionalProperties: false },
  ),
  dutyLabelsTarget: OneOf([
    Type.Object(
      {
        dutyKind: Type.Literal("labels"),
        prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
        itemId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
        labelDelta: Type.Object(
          {
            add: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
              maxItems: 32,
            }),
            remove: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
              maxItems: 32,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        dutyKind: Type.Literal("labels"),
        itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
        labelDelta: Type.Object(
          {
            add: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
              maxItems: 32,
            }),
            remove: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
              maxItems: 32,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ]),
  dutyBoardTarget: Type.Object(
    {
      dutyKind: Type.Literal("board"),
      itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
      boardState: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false },
  ),
  dutyStewardTarget: Type.Object(
    {
      dutyKind: Type.Literal("steward"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
    },
    { additionalProperties: false },
  ),
  dutyReflectionTarget: Type.Object(
    {
      dutyKind: Type.Literal("reflection"),
      prNumber: Type.Optional(Type.Integer({ minimum: 1, maximum: 99999999 })),
      itemId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
    },
    { additionalProperties: false },
  ),
  dutyEpicAcceptTarget: Type.Object(
    {
      dutyKind: Type.Literal("epic-accept"),
      epicId: Type.Ref("common.schema.json#/$defs/subjectId"),
    },
    { additionalProperties: false },
  ),
  dutyFollowupSettleTarget: Type.Object(
    {
      dutyKind: Type.Literal("followup-settle"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
      itemId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
    },
    { additionalProperties: false },
  ),
  dutyRedBaseCheckTarget: Type.Object(
    {
      dutyKind: Type.Literal("red-base-check"),
      defaultBranchSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
    },
    { additionalProperties: false },
  ),
  dutyReleaseTagTarget: Type.Object(
    {
      dutyKind: Type.Literal("release-tag"),
      prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
    },
    { additionalProperties: false },
  ),
  dutyProgressReviewTarget: Type.Object(
    {
      dutyKind: Type.Literal("progress-review"),
      epicId: Type.Optional(Type.Ref("common.schema.json#/$defs/subjectId")),
    },
    { additionalProperties: false },
  ),
  dutyConflictRateRefreshTarget: Type.Object(
    { dutyKind: Type.Literal("conflict-rate-refresh") },
    { additionalProperties: false },
  ),
  dutyOfferTarget: OneOf([
    Type.Ref("#/$defs/dutyNoticeTarget"),
    Type.Ref("#/$defs/dutyLabelsTarget"),
    Type.Ref("#/$defs/dutyBoardTarget"),
    Type.Ref("#/$defs/dutyStewardTarget"),
    Type.Ref("#/$defs/dutyReflectionTarget"),
    Type.Ref("#/$defs/dutyEpicAcceptTarget"),
    Type.Ref("#/$defs/dutyFollowupSettleTarget"),
    Type.Ref("#/$defs/dutyRedBaseCheckTarget"),
    Type.Ref("#/$defs/dutyReleaseTagTarget"),
    Type.Ref("#/$defs/dutyProgressReviewTarget"),
    Type.Ref("#/$defs/dutyConflictRateRefreshTarget"),
  ]),
  prChangedEvent: Type.Object(
    {
      kind: Type.Literal("pr.changed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          mergeableState: Type.Enum(
            ["clean", "dirty", "blocked", "behind", "unknown"],
            { type: "string" },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  trackerChangedEvent: Type.Object(
    {
      kind: Type.Literal("tracker.changed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
          itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          state: Type.String({ minLength: 1, maxLength: 64 }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workOfferedEvent: Type.Object(
    {
      kind: Type.Literal("work.offered"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          offerId: Type.Ref("common.schema.json#/$defs/hex128"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          actionKind: Type.Enum(
            [
              "pickup",
              "conflict.resolve",
              "review.respond",
              "ci.repair",
              "followup.execute",
            ],
            { type: "string" },
          ),
          target: Type.Ref("#/$defs/workOfferTarget"),
          allowedProviders: Type.Optional(Type.Ref("#/$defs/allowedProviders")),
          evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          contextBundles: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/contextBundleRef"), {
              maxItems: 32,
            }),
          ),
          mayAsk: Type.Optional(Type.Literal(true)),
          answers: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/answeredQuestion"), {
              minItems: 1,
              maxItems: 2,
            }),
          ),
          requiredConnectors: Type.Optional(
            Type.Array(
              Type.Ref("common.schema.json#/$defs/connectorProfileId"),
              { maxItems: 32 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  dutyOfferedEvent: Type.Object(
    {
      kind: Type.Literal("duty.offered"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("notice"),
            target: Type.Ref("#/$defs/dutyNoticeTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("labels"),
            target: Type.Ref("#/$defs/dutyLabelsTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("board"),
            target: Type.Ref("#/$defs/dutyBoardTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("steward"),
            target: Type.Ref("#/$defs/dutyStewardTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("reflection"),
            target: Type.Ref("#/$defs/dutyReflectionTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("epic-accept"),
            target: Type.Ref("#/$defs/dutyEpicAcceptTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("followup-settle"),
            target: Type.Ref("#/$defs/dutyFollowupSettleTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("red-base-check"),
            target: Type.Ref("#/$defs/dutyRedBaseCheckTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("release-tag"),
            target: Type.Ref("#/$defs/dutyReleaseTagTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("progress-review"),
            target: Type.Ref("#/$defs/dutyProgressReviewTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerId: Type.Ref("common.schema.json#/$defs/hex128"),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            dutyKind: Type.Literal("conflict-rate-refresh"),
            target: Type.Ref("#/$defs/dutyConflictRateRefreshTarget"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            evaluationGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            offerExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            contextBundles: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/contextBundleRef"),
                { maxItems: 32 },
              ),
            ),
            requiredConnectors: Type.Optional(
              Type.Array(
                Type.Ref("common.schema.json#/$defs/connectorProfileId"),
                { maxItems: 32 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  workPublicationApprovedEvent: Type.Object(
    {
      kind: Type.Literal("work.publication.approved"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          approvalId: Type.String({ pattern: "^[a-f0-9]{24}$" }),
          digest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workStoppedEvent: Type.Object(
    {
      kind: Type.Literal("work.stopped"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          scope: Type.Enum(["attempt", "drive", "stage", "repo", "hub"], {
            type: "string",
          }),
          targetId: Type.Ref("common.schema.json#/$defs/subjectId"),
          requestRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          reason: Type.String({ minLength: 1, maxLength: 256 }),
          cancelActiveAttempt: Type.Boolean(),
          stoppedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  grantChangedEvent: Type.Object(
    {
      kind: Type.Literal("grant.changed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          changeKind: Type.Enum(
            ["expanded", "narrowed", "revoked", "owner-changed"],
            { type: "string" },
          ),
          removedRepositories: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
              maxItems: 500,
            }),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  repoDefaultBranchMovedEvent: Type.Object(
    {
      kind: Type.Literal("repo.default-branch-moved"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
          defaultBranch: Type.Ref("common.schema.json#/$defs/branchName"),
          previousSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          newSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostConfigUpdatedEvent: Type.Object(
    {
      kind: Type.Literal("host.config.updated"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          configRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          configDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
          updatedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostFeedEvent: OneOf([
    Type.Ref("#/$defs/prChangedEvent"),
    Type.Ref("#/$defs/trackerChangedEvent"),
    Type.Ref("#/$defs/workOfferedEvent"),
    Type.Ref("#/$defs/dutyOfferedEvent"),
    Type.Ref("#/$defs/workStoppedEvent"),
    Type.Ref("#/$defs/workPublicationApprovedEvent"),
    Type.Ref("#/$defs/grantChangedEvent"),
    Type.Ref("#/$defs/repoDefaultBranchMovedEvent"),
    Type.Ref("#/$defs/hostConfigUpdatedEvent"),
  ]),
  hostFeedRequest: Type.Object(
    {
      kind: Type.Literal("host.feed"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          cursor: Type.Ref("common.schema.json#/$defs/nullableCursorToken"),
          publicationEvents: Type.Optional(Type.Literal(true)),
          // The host takes work on pull requests that Jig did not open.
          takenOverPulls: Type.Optional(Type.Literal(true)),
          followupPickupLabel: Type.Optional(Type.Literal(true)),
          questions: Type.Optional(Type.Literal(true)),
          ackedStreamSeq: Type.Optional(
            Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          ),
          waitMs: Type.Integer({ minimum: 0, maximum: 30000 }),
          maxEvents: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostBatchReply: Type.Object(
    {
      kind: Type.Literal("host.batch"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          cursor: Type.Ref("common.schema.json#/$defs/nullableCursorToken"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          reset: Type.Optional(Type.Boolean()),
          resetReason: Type.Optional(
            Type.Enum(["cursor-expired", "grant-narrowed", "restore-resync"], {
              type: "string",
            }),
          ),
          events: Type.Array(Type.Ref("#/$defs/hostFeedEvent"), {
            maxItems: 200,
          }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostResyncRequest: Type.Object(
    {
      kind: Type.Literal("host.resync"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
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
  hostResyncReply: Type.Object(
    {
      kind: Type.Literal("host.resync"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          complete: Type.Boolean(),
          page: Type.Ref("common.schema.json#/$defs/pageInfo"),
          completionCursor: Type.Ref(
            "common.schema.json#/$defs/nullableCursorToken",
          ),
          activeOffers: Type.Array(
            OneOf([
              Type.Ref("#/$defs/workOfferedEvent"),
              Type.Ref("#/$defs/dutyOfferedEvent"),
            ]),
            { maxItems: 200 },
          ),
          stoppedTargets: Type.Array(
            Type.Ref("common.schema.json#/$defs/subjectId"),
            { maxItems: 200 },
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostAckRequest: Type.Object(
    {
      kind: Type.Literal("host.ack"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          streamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          cursor: Type.Ref("common.schema.json#/$defs/cursorToken"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  hostAckReply: Type.Object(
    {
      kind: Type.Literal("host.acked"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          ackedStreamSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  accountWallSample: Type.Object(
    {
      provider: Type.String({ minLength: 1, maxLength: 64 }),
      state: Type.Enum(["ok", "approaching", "exhausted"], { type: "string" }),
      resetsAtMs: Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
    },
    { additionalProperties: false },
  ),
  unplacedWorkSample: Type.Object(
    {
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      reason: Type.String({ minLength: 1, maxLength: 256 }),
    },
    { additionalProperties: false },
  ),
  hostStatusRequest: Type.Object(
    {
      kind: Type.Literal("host.status"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          hostSampleSeq: Type.Ref("common.schema.json#/$defs/posSeq"),
          sampledAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          availableSlots: Type.Integer({ minimum: 0, maximum: 200 }),
          usableSlots: Type.Optional(
            Type.Integer({ minimum: 0, maximum: 200 }),
          ),
          stageSlots: Type.Optional(
            Type.Object(
              {
                pickup: Type.Optional(
                  Type.Integer({ minimum: 0, maximum: 200 }),
                ),
                repair: Type.Optional(
                  Type.Integer({ minimum: 0, maximum: 200 }),
                ),
                followup: Type.Optional(
                  Type.Integer({ minimum: 0, maximum: 200 }),
                ),
                review: Type.Optional(
                  Type.Integer({ minimum: 0, maximum: 200 }),
                ),
              },
              { additionalProperties: false },
            ),
          ),
          limitedBy: Type.Optional(BoundedCode),
          totalSlots: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
          hostKind: Type.Optional(
            Type.Enum(["personal", "shared"], { type: "string" }),
          ),
          activeAttempts: Type.Integer({ minimum: 0, maximum: 200 }),
          degraded: Type.Boolean(),
          accountWalls: Type.Optional(
            Type.Array(Type.Ref("#/$defs/accountWallSample"), { maxItems: 32 }),
          ),
          runnerToolHolds: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  runner: Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" }),
                  retryAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                },
                { additionalProperties: false },
              ),
              { maxItems: 32 },
            ),
          ),
          runnerProviderRoutes: Type.Optional(
            Type.Ref("#/$defs/runnerProviderRoutes"),
          ),
          testPostgresMajors: Type.Optional(
            Type.Ref("#/$defs/testPostgresMajors"),
          ),
          runnerSettingsRevision: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
          accountBudgets: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/accountBudget"), {
              maxItems: 200,
            }),
          ),
          quotaBlockedUntilMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
          quotaWaits: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  untilMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                },
                { additionalProperties: false },
              ),
              { maxItems: 32 },
            ),
          ),
          unplacedWork: Type.Optional(
            Type.Array(Type.Ref("#/$defs/unplacedWorkSample"), {
              maxItems: 32,
            }),
          ),
          appliedConfigRevision: Type.Optional(
            Type.Ref("common.schema.json#/$defs/nonNegSeq"),
          ),
          rejectedConfigRevision: Type.Optional(
            Type.Ref("common.schema.json#/$defs/posSeq"),
          ),
          configStatus: Type.Optional(
            Type.Enum(["none", "applied", "rejected"], { type: "string" }),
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
    },
    { additionalProperties: false },
  ),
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
};
