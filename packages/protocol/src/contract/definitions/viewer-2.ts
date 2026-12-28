// Scope: the viewer definitions of the hosted hub contract, part 2 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";
import { BoundedCode, OneOf } from "../portable.ts";
import { endedAttempts } from "./viewer-ended.ts";

export const viewerPart2 = {
  followupWrites: Type.Array(
    Type.Object(
      {
        what: Type.String({ minLength: 1, maxLength: 128 }),
        url: Type.String({ minLength: 1, maxLength: 1024 }),
      },
      { additionalProperties: false },
    ),
    { minItems: 1, maxItems: 8 },
  ),
  workListSortSpec: Type.Object(
    {
      field: Type.Enum(
        [
          "updatedAtMs",
          "closedAtMs",
          "priority",
          "driveState",
          "prNumber",
          "workId",
        ],
        { type: "string" },
      ),
      direction: Type.Ref("common.schema.json#/$defs/sortDirection"),
    },
    { additionalProperties: false },
  ),
  workListRequest: Type.Object(
    {
      kind: Type.Literal("work.list"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
          pageCursor: Type.Optional(
            Type.Ref("common.schema.json#/$defs/cursorToken"),
          ),
          sort: Type.Optional(
            Type.Array(Type.Ref("#/$defs/workListSortSpec"), {
              minItems: 1,
              maxItems: 4,
            }),
          ),
          filter: Type.Optional(Type.Ref("#/$defs/workListFilter")),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  // Outside lists tracker work for a browser that asks for it. Older browsers
  // use it during search. All groups remain within the viewer's grant.
  workGroup: Type.Enum(["active", "pulls", "queue", "outside"], {
    type: "string",
  }),
  workListReply: Type.Object(
    {
      kind: Type.Literal("work.list"),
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
          items: Type.Array(Type.Ref("#/$defs/viewerRowUpdate"), {
            maxItems: 200,
          }),
          page: Type.Ref("common.schema.json#/$defs/pageInfo"),
          endedAttempts,
          // Counts open work in the three choices. A search also counts
          // matching rows outside those choices for older pages. A page opting
          // into tracker progress gets its separate count, incl. on a search.
          groupCounts: Type.Optional(
            Type.Object(
              {
                active: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
                pulls: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
                queue: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
                outsideProgress: Type.Optional(
                  Type.Ref("common.schema.json#/$defs/nonNegSeq"),
                ),
                outside: Type.Optional(
                  Type.Ref("common.schema.json#/$defs/nonNegSeq"),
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
  workShowRequest: Type.Object(
    {
      kind: Type.Literal("work.show"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        { workId: Type.Ref("common.schema.json#/$defs/subjectId") },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workShowReply: Type.Object(
    {
      kind: Type.Literal("work.show"),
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
          row: Type.Ref("#/$defs/viewerRowUpdate"),
          ranOn: Type.Optional(
            Type.Object(
              {
                place: Type.Optional(BoundedCode),
                name: OneOf([
                  Type.String({ minLength: 1, maxLength: 128 }),
                  Type.Null(),
                ]),
              },
              { additionalProperties: false },
            ),
          ),
          approvalHistory: Type.Optional(
            Type.Ref("common.schema.json#/$defs/approvalEvidence"),
          ),
          activeAttempt: OneOf([
            Type.Ref("common.schema.json#/$defs/posSeq"),
            Type.Null(),
          ]),
          receiptIds: Type.Optional(
            Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
              maxItems: 64,
            }),
          ),
          threads: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
                  status: Type.Enum(["open", "resolved"], { type: "string" }),
                  updatedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
                },
                { additionalProperties: false },
              ),
              { maxItems: 200 },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  feedReceiptGetRequest: Type.Object(
    {
      kind: Type.Literal("receipt.get"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          receiptId: Type.Ref("common.schema.json#/$defs/subjectId"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  feedReceiptGetReply: Type.Object(
    {
      kind: Type.Literal("receipt.detail"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          receiptId: Type.Ref("common.schema.json#/$defs/subjectId"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
          attempt: Type.Ref("common.schema.json#/$defs/posSeq"),
          outcome: Type.String({ minLength: 1, maxLength: 64 }),
          summary: Type.Optional(
            Type.String({ minLength: 1, maxLength: 1024 }),
          ),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  feedThreadGetRequest: Type.Object(
    {
      kind: Type.Literal("thread.get"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  feedThreadGetReply: Type.Object(
    {
      kind: Type.Literal("thread.detail"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          threadId: Type.Ref("common.schema.json#/$defs/subjectId"),
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
          threadRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          resolved: Type.Boolean(),
          summary: Type.Optional(
            Type.String({ minLength: 1, maxLength: 1024 }),
          ),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workDispatchRequest: Type.Object(
    {
      kind: Type.Literal("work.dispatch"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          // The newest attempt that the page showed, null when it showed
          // none. Without it the Hub decides as it did before the field.
          attempt: Type.Optional(
            OneOf([Type.Ref("common.schema.json#/$defs/posSeq"), Type.Null()]),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workRetryRequest: Type.Object(
    {
      kind: Type.Literal("work.retry"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedInboxId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/subjectId"),
          ),
          attempt: Type.Optional(Type.Ref("common.schema.json#/$defs/posSeq")),
          reason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workHoldRequest: Type.Object(
    {
      kind: Type.Literal("work.hold"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          reason: Type.String({ minLength: 1, maxLength: 512 }),
          holdUntilAtMs: Type.Optional(
            Type.Ref("common.schema.json#/$defs/epochMs"),
          ),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workReleaseRequest: Type.Object(
    {
      kind: Type.Literal("work.release"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
          holdId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/subjectId"),
          ),
          reason: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  workStopRequest: Type.Object(
    {
      kind: Type.Literal("work.stop"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: OneOf([
        Type.Object(
          {
            scope: Type.Literal("stage"),
            stage: Type.Enum(["pickup", "drive", "followup", "steward"], {
              type: "string",
            }),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reason: Type.String({ minLength: 1, maxLength: 256 }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            scope: Type.Enum(["attempt", "drive"], { type: "string" }),
            workId: Type.Ref("common.schema.json#/$defs/subjectId"),
            attempt: Type.Optional(
              Type.Ref("common.schema.json#/$defs/posSeq"),
            ),
            idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
            reason: Type.String({ minLength: 1, maxLength: 256 }),
          },
          { additionalProperties: false },
        ),
      ]),
    },
    { additionalProperties: false },
  ),
  requestRecordedReply: Type.Object(
    {
      kind: Type.Literal("request.recorded"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          requestId: Type.Ref("common.schema.json#/$defs/subjectId"),
          requestRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          state: Type.Enum(
            ["recorded", "applied", "superseded", "rejected", "expired"],
            { type: "string" },
          ),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  requestShowRequest: Type.Object(
    {
      kind: Type.Literal("request.show"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        { requestId: Type.Ref("common.schema.json#/$defs/subjectId") },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  requestStatusReply: Type.Object(
    {
      kind: Type.Literal("request.status"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          requestId: Type.Ref("common.schema.json#/$defs/subjectId"),
          requestRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          verb: Type.Enum(
            ["work.retry", "work.hold", "work.release", "work.stop"],
            { type: "string" },
          ),
          targetId: Type.Ref("common.schema.json#/$defs/subjectId"),
          state: Type.Enum(
            ["recorded", "applied", "superseded", "rejected", "expired"],
            { type: "string" },
          ),
          recordedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          updatedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  watchRecord: OneOf([
    Type.Object(
      {
        kind: Type.Literal("watch.snapshot"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            cursor: Type.Ref("common.schema.json#/$defs/cursorToken"),
            streamSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            complete: Type.Boolean(),
            rows: Type.Array(Type.Ref("#/$defs/viewerRowUpdate"), {
              maxItems: 500,
            }),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("watch.batch"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            cursor: Type.Ref("common.schema.json#/$defs/nullableCursorToken"),
            streamSeq: Type.Ref("common.schema.json#/$defs/nonNegSeq"),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
            updates: Type.Array(Type.Ref("#/$defs/viewerRowUpdate"), {
              maxItems: 200,
            }),
            removals: Type.Array(
              Type.Ref("common.schema.json#/$defs/subjectId"),
              { maxItems: 200 },
            ),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
    Type.Object(
      {
        kind: Type.Literal("watch.reset"),
        v: Type.Literal(1),
        id: Type.Ref("common.schema.json#/$defs/idToken"),
        payload: Type.Object(
          {
            reason: Type.Enum(
              ["scope-changed", "grant-narrowed", "cursor-expired"],
              { type: "string" },
            ),
            grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
            scopeDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          },
          { additionalProperties: false },
        ),
      },
      { additionalProperties: false },
    ),
  ]),
};
