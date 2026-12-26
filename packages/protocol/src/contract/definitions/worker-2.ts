// Scope: the worker definitions of the hosted hub contract, part 2 of
// 2 of the TypeBox declaration of design/hub-protocol/schemas/worker.schema.json.
import { Type } from "typebox";

export const workerPart2 = {
  workerSnapshotFile: Type.Object(
    {
      snapshotId: Type.Ref("common.schema.json#/$defs/hex128"),
      workId: Type.Ref("common.schema.json#/$defs/subjectId"),
      repo: Type.Ref("common.schema.json#/$defs/repoSlug"),
      evidenceRevision: Type.Ref("common.schema.json#/$defs/posSeq"),
      authorityGeneration: Type.Ref("common.schema.json#/$defs/posSeq"),
      observedAtMs: Type.Ref("common.schema.json#/$defs/epochMs"),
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
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            body: Type.Optional(Type.String({ maxLength: 32768 })),
          },
          { additionalProperties: false },
        ),
      ),
      tracker: Type.Optional(
        Type.Object(
          {
            sourceInstanceId: Type.Ref("common.schema.json#/$defs/subjectId"),
            itemId: Type.Ref("common.schema.json#/$defs/subjectId"),
            issueKey: Type.Optional(
              Type.String({ minLength: 1, maxLength: 64 }),
            ),
            url: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
            state: Type.String({ minLength: 1, maxLength: 64 }),
            labels: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
              maxItems: 64,
            }),
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
            body: Type.Optional(Type.String({ maxLength: 32768 })),
            comments: Type.Optional(
              Type.Array(Type.Ref("common.schema.json#/$defs/sourceComment"), {
                maxItems: 50,
              }),
            ),
            links: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    relation: Type.String({ minLength: 1, maxLength: 64 }),
                    issueKey: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 64 }),
                    ),
                    title: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 256 }),
                    ),
                    url: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 512 }),
                    ),
                  },
                  { additionalProperties: false },
                ),
                { maxItems: 64 },
              ),
            ),
            attachments: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    title: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 256 }),
                    ),
                    subtitle: Type.Optional(
                      Type.String({ minLength: 1, maxLength: 256 }),
                    ),
                    url: Type.String({ minLength: 1, maxLength: 512 }),
                  },
                  { additionalProperties: false },
                ),
                { maxItems: 64 },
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
        Type.Array(Type.Ref("common.schema.json#/$defs/reviewSummaryFinding"), {
          minItems: 0,
          maxItems: 200,
        }),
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
              rawPath: Type.Optional(
                Type.String({ minLength: 1, maxLength: 4096 }),
              ),
              isSummary: Type.Optional(Type.Literal(true)),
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
            alreadyFiled: Type.Optional(
              Type.Array(
                Type.Object(
                  {
                    issueNumber: Type.Integer({
                      minimum: 1,
                      maximum: 99999999,
                    }),
                    title: Type.String({ maxLength: 256 }),
                  },
                  { additionalProperties: false },
                ),
                { minItems: 1, maxItems: 100 },
              ),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      policy: Type.Optional(
        Type.Object(
          {
            policyDigest: Type.Ref("common.schema.json#/$defs/sha256Digest"),
            policyVersion: Type.Ref("common.schema.json#/$defs/posSeq"),
            mergeDelegated: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
};
