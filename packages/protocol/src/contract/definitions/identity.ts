// Scope: the identity definitions of the hosted hub contract, the TypeBox
// declaration of design/hub-protocol/schemas/identity.schema.json.
import { Type } from "typebox";
import { type ContractDocument, OneOf, OpaqueMap } from "../portable.ts";

/** What a reply says of a token for an agent, and `null` for a program's. The
 * topics stay unnamed: whoever holds the list learns how many there are. */
const agentTermsShown = OneOf([
  Type.Object(
    {
      createTopics: Type.Boolean(),
      namedTopics: Type.Integer({ minimum: 0, maximum: 50 }),
    },
    { additionalProperties: false },
  ),
  Type.Null(),
]);

export const identity: ContractDocument = {
  file: "identity.schema.json",
  id: "https://jig-harness.dev/design/hub-protocol/schemas/identity.schema.json",
  title:
    "Hosted Hub Protocol Boundary 1: Identity, Epoch, Enrollment, Policy Sync and Admin Controls",
  definitions: {
    epochFetchRequest: Type.Object(
      {
        kind: Type.Literal("epoch.fetch"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            expectedInstanceId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    epochCurrentReply: Type.Object(
      {
        kind: Type.Literal("epoch.current"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
            recoveryEpoch: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            quarantineActive: Type.Boolean(),
            quarantineEndsAtMs: Type.Optional(
              Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
            ),
            issuedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            retryMs: Type.Optional(
              Type.Ref("common.schema.json#/$defs/durationMs"),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    joinStartRequest: Type.Object(
      {
        kind: Type.Literal("join.start"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            publicKey: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            keyFingerprint: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            encryptionPublicKey: Type.Ref(
              "common.schema.json#/$defs/base64UrlToken",
            ),
            encryptionKeyFingerprint: Type.Ref(
              "common.schema.json#/$defs/sha256Digest",
            ),
            role: Type.Enum(["dispatcher", "integration"], { type: "string" }),
            hostMode: Type.Enum(["dispatcher", "integration"], {
              type: "string",
            }),
            hostKind: Type.Enum(["personal", "shared"], { type: "string" }),
            totalSlots: Type.Integer({ minimum: 0, maximum: 200 }),
            label: Type.String({ minLength: 1, maxLength: 128 }),
            requestedScope: Type.Ref("common.schema.json#/$defs/hostScope"),
            challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    joinStartedReply: Type.Object(
      {
        kind: Type.Literal("join.started"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            joinId: Type.Ref("common.schema.json#/$defs/hex128"),
            pollToken: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            userCode: Type.String({
              minLength: 6,
              maxLength: 32,
              pattern: "^[A-Z0-9-]+$",
            }),
            verificationUri: Type.String({ minLength: 8, maxLength: 512 }),
            pollIntervalMs: Type.Ref("common.schema.json#/$defs/durationMs"),
            expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    joinStatusRequest: Type.Object(
      {
        kind: Type.Literal("join.status"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            joinId: Type.Ref("common.schema.json#/$defs/hex128"),
            pollToken: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    joinStatusReply: Type.Object(
      {
        kind: Type.Literal("join.status"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: OneOf([
          Type.Object(
            {
              joinId: Type.Ref("common.schema.json#/$defs/hex128"),
              status: Type.Literal("approved"),
              challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
              joinGrantToken: Type.Ref("common.schema.json#/$defs/cursorToken"),
              redeemChallenge: Type.Ref(
                "common.schema.json#/$defs/base64UrlToken",
              ),
              retryMs: Type.Optional(
                Type.Ref("common.schema.json#/$defs/durationMs"),
              ),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              joinId: Type.Ref("common.schema.json#/$defs/hex128"),
              status: Type.Enum(["pending", "denied", "expired"], {
                type: "string",
              }),
              challenge: Type.Ref("common.schema.json#/$defs/base64UrlToken"),
              retryMs: Type.Optional(
                Type.Ref("common.schema.json#/$defs/durationMs"),
              ),
            },
            { additionalProperties: false },
          ),
        ]),
      },
      { additionalProperties: false },
    ),
    joinRedeemRequest: Type.Object(
      {
        kind: Type.Literal("join.redeem"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            joinGrantToken: Type.Ref("common.schema.json#/$defs/cursorToken"),
            redeemChallenge: Type.Ref(
              "common.schema.json#/$defs/base64UrlToken",
            ),
            initialIncarnation: Type.Ref("common.schema.json#/$defs/idToken"),
            hostKeyFingerprint: Type.Ref(
              "common.schema.json#/$defs/sha256Digest",
            ),
            encryptionKeyFingerprint: Type.Ref(
              "common.schema.json#/$defs/sha256Digest",
            ),
            hubKeyFingerprint: Type.Ref(
              "common.schema.json#/$defs/sha256Digest",
            ),
            hostProofSignature: Type.Ref(
              "common.schema.json#/$defs/base64UrlToken",
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    joinRedeemedReply: Type.Object(
      {
        kind: Type.Literal("join.redeemed"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
            hostId: Type.Ref("common.schema.json#/$defs/hex128"),
            activeIncarnation: Type.Ref("common.schema.json#/$defs/idToken"),
            credentialId: Type.Ref("common.schema.json#/$defs/idToken"),
            sealedCredential: Type.Ref(
              "common.schema.json#/$defs/base64UrlToken",
            ),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            scope: Type.Ref("common.schema.json#/$defs/hostScope"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    hostHelloRequest: Type.Object(
      {
        kind: Type.Literal("host.hello"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            hostMode: Type.Enum(["dispatcher", "integration"], {
              type: "string",
            }),
            packageDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            protocolVersions: Type.Array(
              Type.Ref("common.schema.json#/$defs/posSeq"),
              { minItems: 1, maxItems: 16 },
            ),
            capabilities: Type.Array(
              Type.Ref("common.schema.json#/$defs/subjectId"),
              { maxItems: 64 },
            ),
            ownerEligible: Type.Boolean(),
            hostKind: Type.Optional(
              Type.Enum(["personal", "shared"], { type: "string" }),
            ),
            totalSlots: Type.Optional(
              Type.Integer({ minimum: 0, maximum: 200 }),
            ),
            previousIncarnation: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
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
      },
      { additionalProperties: false },
    ),
    hostHelloReply: Type.Object(
      {
        kind: Type.Literal("host.hello"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
            hostId: Type.Ref("common.schema.json#/$defs/hex128"),
            incarnation: Type.Ref("common.schema.json#/$defs/idToken"),
            fencedIncarnation: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            bindingAuthorityGenerations: Type.Optional(
              OpaqueMap(Type.Ref("common.schema.json#/$defs/posSeq"), {
                maxProperties: 64,
                propertyNames: { pattern: "^[a-z][A-Za-z0-9]{0,63}$" },
              }),
            ),
            recoveryEpoch: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            quarantineActive: Type.Boolean(),
            quarantineEndsAtMs: Type.Optional(
              Type.Ref("common.schema.json#/$defs/nullableEpochMs"),
            ),
            scope: Type.Ref("common.schema.json#/$defs/hostScope"),
            manifestDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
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
    credentialRefreshRequest: Type.Object(
      {
        kind: Type.Literal("credential.refresh"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            newPublicKey: Type.Optional(
              Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            ),
            newKeyFingerprint: Type.Optional(
              Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ),
            encryptionPublicKey: Type.Optional(
              Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            ),
            encryptionKeyFingerprint: Type.Optional(
              Type.Ref("common.schema.json#/$defs/sha256Digest"),
            ),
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
      },
      { additionalProperties: false },
    ),
    credentialRefreshedReply: Type.Object(
      {
        kind: Type.Literal("credential.refreshed"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            credentialId: Type.Ref("common.schema.json#/$defs/idToken"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            rotatedKey: Type.Boolean(),
            sealedCredential: Type.Optional(
              Type.Ref("common.schema.json#/$defs/base64UrlToken"),
            ),
            priorCredentialGraceEndsAtMs: Type.Optional(
              Type.Ref("common.schema.json#/$defs/epochMs"),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    hostLeaveRequest: Type.Object(
      {
        kind: Type.Literal("host.leave"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reason: Type.Enum(
              ["operator-leave", "decommission", "key-rotation-cleanup"],
              { type: "string" },
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    hostLeftReply: Type.Object(
      {
        kind: Type.Literal("host.left"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            hostId: Type.Ref("common.schema.json#/$defs/hex128"),
            revokedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            alreadyRevoked: Type.Boolean(),
            releasedLeaseCount: Type.Integer({ minimum: 0, maximum: 500 }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    policyRules: Type.Object(
      {
        priorityOrder: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
            maxItems: 16,
          }),
        ),
        overlapPolicy: Type.Optional(
          Type.Enum(["block-same-area", "allow-parallel", "serial-repo"], {
            type: "string",
          }),
        ),
        serialGroups: Type.Optional(
          Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
            maxItems: 32,
          }),
        ),
        batchPickupEnabled: Type.Optional(Type.Boolean()),
        maxBatchItems: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
      },
      { additionalProperties: false },
    ),
    policySyncRequest: Type.Object(
      {
        kind: Type.Literal("policy.sync"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            ownerLeaseId: Type.Ref("common.schema.json#/$defs/hex128"),
            ownerGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
            defaultBranch: Type.Ref("common.schema.json#/$defs/branchName"),
            defaultBranchSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
            policyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            policyVersion: Type.Ref("common.schema.json#/$defs/posSeq"),
            mergeDelegated: Type.Optional(Type.Boolean()),
            allowedProcedures: Type.Optional(
              Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
                maxItems: 64,
              }),
            ),
            policyRules: Type.Optional(Type.Ref("#/$defs/policyRules")),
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
      },
      { additionalProperties: false },
    ),
    policySyncedReply: Type.Object(
      {
        kind: Type.Literal("policy.synced"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
            policyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            acceptedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            changed: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    healthCheckReply: Type.Object(
      {
        kind: Type.Literal("health.status"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            status: Type.Enum(["ok", "quarantine", "degraded", "paused"], {
              type: "string",
            }),
            instanceId: Type.Ref("common.schema.json#/$defs/idToken"),
            recoveryEpoch: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            hubCircuitBreakers: Type.Ref(
              "common.schema.json#/$defs/hubCircuitBreakers",
            ),
            quarantineActive: Type.Boolean(),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      },
      { additionalProperties: false },
    ),
    viewerTokenIssueRequest: Type.Object(
      {
        kind: Type.Literal("viewer.token.issue"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            label: Type.String({ minLength: 1, maxLength: 128 }),
            tokenClass: Type.Enum(["human-cli", "human-mcp", "service-read"], {
              type: "string",
            }),
            capabilities: Type.Array(
              Type.Ref("common.schema.json#/$defs/viewerCapability"),
              { minItems: 1, maxItems: 8 },
            ),
            repositories: Type.Optional(
              Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
                maxItems: 500,
              }),
            ),
            ttlMs: Type.Ref("common.schema.json#/$defs/durationMs"),
            clientCorrelationId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
            forAgent: Type.Optional(
              Type.Object(
                {
                  createTopics: Type.Boolean(),
                  topics: Type.Optional(
                    Type.Array(
                      Type.Ref("common.schema.json#/$defs/subjectId"),
                      { maxItems: 50 },
                    ),
                  ),
                },
                { additionalProperties: false },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    viewerTokenIssuedReply: Type.Object(
      {
        kind: Type.Literal("viewer.token.issued"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            tokenId: Type.Ref("common.schema.json#/$defs/hex128"),
            token: Type.Ref("common.schema.json#/$defs/cursorToken"),
            tokenClass: Type.Enum(["human-cli", "human-mcp", "service-read"], {
              type: "string",
            }),
            capabilities: Type.Array(
              Type.Ref("common.schema.json#/$defs/viewerCapability"),
              { minItems: 1, maxItems: 8 },
            ),
            repositories: Type.Optional(
              Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
                maxItems: 500,
              }),
            ),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            clientCorrelationId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
            expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            forAgent: Type.Optional(agentTermsShown),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    viewerTokenRefreshRequest: Type.Object(
      {
        kind: Type.Literal("viewer.token.refresh"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            tokenId: Type.Ref("common.schema.json#/$defs/hex128"),
            clientCorrelationId: Type.Optional(
              Type.Ref("common.schema.json#/$defs/idToken"),
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    viewerTokenRevokeRequest: Type.Object(
      {
        kind: Type.Literal("viewer.token.revoke"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            tokenId: Type.Ref("common.schema.json#/$defs/hex128"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    viewerTokenRevokedReply: Type.Object(
      {
        kind: Type.Literal("viewer.token.revoked"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            tokenId: Type.Ref("common.schema.json#/$defs/hex128"),
            revokedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            alreadyRevoked: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    viewerTokenListRequest: Type.Object(
      {
        kind: Type.Literal("viewer.token.list"),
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
    viewerTokenListReply: Type.Object(
      {
        kind: Type.Literal("viewer.token.list"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            items: Type.Array(
              Type.Object(
                {
                  tokenId: Type.Ref("common.schema.json#/$defs/hex128"),
                  clientCorrelationId: Type.Optional(
                    Type.Ref("common.schema.json#/$defs/idToken"),
                  ),
                  tokenClass: Type.Enum(
                    ["human-cli", "human-mcp", "service-read"],
                    { type: "string" },
                  ),
                  capabilities: Type.Array(
                    Type.Ref("common.schema.json#/$defs/viewerCapability"),
                    { minItems: 1, maxItems: 8 },
                  ),
                  repositories: Type.Optional(
                    Type.Array(Type.Ref("common.schema.json#/$defs/repoSlug"), {
                      maxItems: 500,
                    }),
                  ),
                  createdAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                  expiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                  revokedAtMs: Type.Ref(
                    "common.schema.json#/$defs/nullableEpochMs",
                  ),
                  forAgent: Type.Optional(agentTermsShown),
                },
                { additionalProperties: false },
              ),
              { maxItems: 200 },
            ),
            page: Type.Ref("common.schema.json#/$defs/pageInfo"),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    hubVersionRequest: Type.Object(
      {
        kind: Type.Literal("hub.version"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object({}, { additionalProperties: false }),
      },
      { additionalProperties: false },
    ),
    hubVersionReply: Type.Object(
      {
        kind: Type.Literal("hub.version"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
        meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
        payload: Type.Object(
          {
            version: OneOf([
              Type.String({
                pattern: "^[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}$",
                maxLength: 29,
              }),
              Type.Null(),
            ]),
            commit: Type.Ref("common.schema.json#/$defs/nullableGitSha40"),
            uncommittedChanges: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    adminStopCommand: Type.Object(
      {
        kind: Type.Literal("admin.stop"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            scope: Type.Enum(["repo", "hub"], { type: "string" }),
            targetId: Type.Ref("common.schema.json#/$defs/subjectId"),
            operatorId: Type.Ref("common.schema.json#/$defs/subjectId"),
            reason: Type.String({ minLength: 1, maxLength: 256 }),
            stoppedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    adminReleaseCommand: Type.Object(
      {
        kind: Type.Literal("admin.release"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            scope: Type.Enum(["repo", "hub"], { type: "string" }),
            targetId: Type.Ref("common.schema.json#/$defs/subjectId"),
            operatorId: Type.Ref("common.schema.json#/$defs/subjectId"),
            reason: Type.String({ minLength: 1, maxLength: 256 }),
            releasedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  },
};
