// Scope: what a person's dashboard says to the Hub about merging a pull
// request (OP-VIEW-16 to OP-VIEW-18), the last part of the TypeBox
// declaration of design/hub-protocol/schemas/viewer.schema.json.
import { Type } from "typebox";
import { OneOf } from "../portable.ts";
import { namedHolds } from "./viewer-holds.ts";

const PrNumber = Type.Integer({ minimum: 1, maximum: 99999999 });

export const viewerPart3 = {
  mergeWait: Type.Enum(
    [
      "evidence",
      "draft",
      "jig-working",
      "checks",
      "check-failed",
      "threads",
      "findings",
      "approval",
      "review",
      "conflict",
      "behind-base",
      "dependency",
      "merge-check",
      "earlier-merge",
      "host",
      "host-silent",
      "hold",
      "stop",
      "human-gate",
      "changes-requested",
    ],
    { type: "string" },
  ),
  mergeEnd: Type.Enum(
    [
      "withdrawn",
      "head-moved",
      "pushed-by-other",
      "changes-requested",
      "hold",
      "stop",
      "human-gate",
      "issue-closed",
      "pull-closed",
      "base-changed",
      "made-draft",
      "protected-paths",
      "check-blocked",
      "check-failed",
      "conflict",
      "check-unfinished",
      "policy-changed",
      "access-ended",
      "time-limit",
      "forge-refused",
      "hub-restored",
    ],
    { type: "string" },
  ),
  mergeWish: Type.Object(
    {
      requestId: Type.Ref("common.schema.json#/$defs/subjectId"),
      mode: Type.Enum(["merge", "check-and-merge", "when-ready"], {
        type: "string",
      }),
      stage: Type.Enum(
        [
          "waiting",
          "checking",
          "sending",
          "verifying",
          "needs-person",
          "merged",
          "ended",
        ],
        { type: "string" },
      ),
      askedBy: Type.String({ minLength: 1, maxLength: 128 }),
      askedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      endsAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      endReason: Type.Optional(Type.Ref("#/$defs/mergeEnd")),
      settledAtMs: Type.Optional(Type.Ref("common.schema.json#/$defs/epochMs")),
      mergeCommitSha: Type.Optional(
        Type.Ref("common.schema.json#/$defs/gitSha40"),
      ),
      forgeMessage: Type.Optional(
        Type.String({ minLength: 1, maxLength: 512 }),
      ),
      // Why the host that was offered this merge leaves it waiting, and that
      // host's label. Only a waiting merge has one.
      waitReason: Type.Optional(
        Type.Object(
          {
            reason: Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" }),
            host: Type.String({ minLength: 1, maxLength: 128 }),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  mergeCheckSummary: Type.Object(
    {
      headSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
      verdict: Type.Ref("common.schema.json#/$defs/mergeCheckVerdict"),
      summary: Type.String({ minLength: 1, maxLength: 1024 }),
      findingCount: Type.Integer({ minimum: 0, maximum: 20 }),
      findings: Type.Optional(
        Type.Array(Type.Ref("common.schema.json#/$defs/mergeCheckFinding"), {
          maxItems: 20,
        }),
      ),
      checkedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
      current: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  mergeControl: Type.Object(
    {
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repoId: Type.Ref("common.schema.json#/$defs/repoSlug"),
      prNumber: PrNumber,
      occurrenceId: Type.Optional(
        Type.Ref("common.schema.json#/$defs/subjectId"),
      ),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      headSha: Type.Optional(Type.Ref("common.schema.json#/$defs/gitSha40")),
      baseRef: Type.Optional(Type.Ref("common.schema.json#/$defs/branchName")),
      button: Type.Enum(["merge", "check-and-merge", "none"], {
        type: "string",
      }),
      whenReady: Type.Enum(["off", "on", "unavailable"], { type: "string" }),
      unavailable: Type.Optional(
        Type.Enum(
          [
            "not-permitted",
            "no-merge-identity",
            "held",
            "failed-check",
            "needs-computer",
            "protected-paths",
            "too-many-protected-paths",
            "pull-closed",
          ],
          { type: "string" },
        ),
      ),
      waitsFor: Type.Array(Type.Ref("#/$defs/mergeWait"), {
        maxItems: 18,
        uniqueItems: true,
      }),
      // Either the count or the whole list, never a list beside a count it
      // could fall short of. `digest` is over the whole list.
      protectedPaths: Type.Optional(
        OneOf([
          Type.Object(
            {
              digest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
              total: Type.Integer({ minimum: 1, maximum: 100000 }),
            },
            { additionalProperties: false },
          ),
          Type.Object(
            {
              digest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
              paths: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
                minItems: 1,
                maxItems: 50,
                uniqueItems: true,
              }),
            },
            { additionalProperties: false },
          ),
        ]),
      ),
      // The failed checks the merge waits for, by name, beside `check-failed`.
      failedChecks: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
          minItems: 1,
          maxItems: 20,
          uniqueItems: true,
        }),
      ),
      // The severe findings of the reviewer's summary that nobody answered, by
      // severity and place, beside `findings`.
      openFindings: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
          minItems: 1,
          maxItems: 20,
          uniqueItems: true,
        }),
      ),
      // What the Hub's last read could not see, beside `evidence`.
      unread: Type.Optional(
        Type.Array(
          Type.Enum(
            [
              "comparison",
              "pull",
              "checks",
              "policy",
              "threads",
              "findings",
              "reviews",
              "mergeability",
              "branch-rules",
            ],
            { type: "string" },
          ),
          { minItems: 1, maxItems: 9, uniqueItems: true },
        ),
      ),
      comparison: Type.Optional(
        Type.Object(
          {
            baseSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
            files: Type.Array(
              Type.Object(
                {
                  path: Type.String({ minLength: 1, maxLength: 512 }),
                  previousPath: Type.Optional(
                    Type.String({ minLength: 1, maxLength: 512 }),
                  ),
                },
                { additionalProperties: false },
              ),
              { maxItems: 299 },
            ),
            checks: Type.Array(
              Type.Object(
                {
                  name: Type.String({ minLength: 1, maxLength: 256 }),
                  required: Type.Boolean(),
                  status: Type.Enum(["pending", "passed", "failed"], {
                    type: "string",
                  }),
                },
                { additionalProperties: false },
              ),
              { maxItems: 100 },
            ),
          },
          { additionalProperties: false },
        ),
      ),
      baseQueue: Type.Optional(
        Type.Object(
          {
            more: Type.Boolean(),
            entries: Type.Array(
              Type.Object(
                {
                  workId: Type.Ref("common.schema.json#/$defs/subjectId"),
                  prNumber: PrNumber,
                  title: Type.Optional(
                    Type.String({ minLength: 1, maxLength: 512 }),
                  ),
                  stage: Type.Enum(
                    [
                      "waiting",
                      "checking",
                      "sending",
                      "verifying",
                      "needs-person",
                    ],
                    { type: "string" },
                  ),
                },
                { additionalProperties: false },
              ),
              { maxItems: 20 },
            ),
          },
          { additionalProperties: false },
        ),
      ),
      releases: Type.Optional(
        Type.Array(
          Type.Object(
            {
              workId: Type.Ref("common.schema.json#/$defs/subjectId"),
              evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
              ...namedHolds,
            },
            { additionalProperties: false },
          ),
          { minItems: 1, maxItems: 20 },
        ),
      ),
      wish: Type.Optional(Type.Ref("#/$defs/mergeWish")),
      check: Type.Optional(Type.Ref("#/$defs/mergeCheckSummary")),
    },
    { additionalProperties: false },
  ),
  mergeWishRequest: Type.Object(
    {
      kind: Type.Literal("merge.wish"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          prNumber: PrNumber,
          mode: Type.Enum(["merge", "check-and-merge", "when-ready"], {
            type: "string",
          }),
          expectedHeadSha: Type.Ref("common.schema.json#/$defs/gitSha40"),
          expectedBaseRef: Type.Ref("common.schema.json#/$defs/branchName"),
          expectedEvidenceRevision: Type.Ref(
            "common.schema.json#/$defs/posSeq",
          ),
          expectedOccurrenceId: Type.Optional(
            Type.Ref("common.schema.json#/$defs/subjectId"),
          ),
          protectedPathsDigest: Type.Optional(
            Type.Ref("common.schema.json#/$defs/sha256Digest"),
          ),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  mergeWithdrawRequest: Type.Object(
    {
      kind: Type.Literal("merge.withdraw"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workId: Type.Ref("common.schema.json#/$defs/subjectId"),
          requestId: Type.Ref("common.schema.json#/$defs/subjectId"),
          idempotencyKey: Type.Ref("common.schema.json#/$defs/subjectId"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  mergeShowRequest: Type.Object(
    {
      kind: Type.Literal("merge.show"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      payload: Type.Object(
        {
          workIds: Type.Array(Type.Ref("common.schema.json#/$defs/subjectId"), {
            minItems: 1,
            maxItems: 50,
            uniqueItems: true,
          }),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  mergeStatusReply: Type.Object(
    {
      kind: Type.Literal("merge.status"),
      v: Type.Literal(1),
      id: Type.Ref("common.schema.json#/$defs/idToken"),
      replyTo: Type.Ref("common.schema.json#/$defs/idToken"),
      meta: Type.Optional(Type.Ref("common.schema.json#/$defs/replyMeta")),
      payload: Type.Object(
        {
          items: Type.Array(Type.Ref("#/$defs/mergeControl"), { maxItems: 50 }),
          truncated: Type.Optional(Type.Literal(true)),
          grantRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
          grantExpiresAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
          serverTimeMs: Type.Ref("common.schema.json#/$defs/epochMs"),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
};
