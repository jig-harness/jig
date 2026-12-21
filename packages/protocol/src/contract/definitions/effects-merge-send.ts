import { Type } from "typebox";
import { OneOf } from "../portable.ts";

const common = (name: string) => Type.Ref(`common.schema.json#/$defs/${name}`);
const closed = { additionalProperties: false } as const;
const mode = Type.Enum(["app", "publisher"], { type: "string" });
const requestId = common("subjectId");
const reservation = common("hex128");
const evidence = common("sha256Digest");
/** Open-ended, so that a page that knows fewer reasons still reads the rest. */
const waitReason = Type.String({ pattern: "^[a-z][a-z0-9-]{0,63}$" });
const target = Type.Object(
  {
    actionKind: Type.Literal("merge.send"),
    requestId,
    repo: common("repoSlug"),
    repositoryId: common("subjectId"),
    prNumber: Type.Integer({ minimum: 1, maximum: 99999999 }),
    headSha: common("gitSha40"),
    baseSha: common("gitSha40"),
    baseRef: common("branchName"),
    forgeLogin: Type.String({ pattern: "^[A-Za-z0-9-]{1,39}$", maxLength: 39 }),
  },
  closed,
);

export const effectsMergeSend = {
  publisherMergeRequest: Type.Object(
    {
      kind: Type.Literal("merge.send"),
      v: Type.Literal(1),
      id: common("idToken"),
      payload: OneOf([
        Type.Object(
          {
            step: Type.Literal("poll"),
            identity: mode,
            repositories: Type.Array(common("repoSlug"), {
              minItems: 1,
              maxItems: 500,
              uniqueItems: true,
            }),
            isolated: Type.Boolean(),
            forRepository: Type.Optional(common("repoSlug")),
            afterRequestId: Type.Optional(requestId),
            dashboardOrigin: Type.String({
              pattern: "^https://[^/]+$",
              maxLength: 255,
            }),
            frontSecretDigest: Type.Optional(evidence),
          },
          closed,
        ),
        // A host that sends no merges reports only whether its agents are
        // kept from the dashboard. It names no repository and no secret.
        Type.Object(
          {
            step: Type.Literal("report"),
            isolated: Type.Boolean(),
            dashboardOrigin: Type.String({
              pattern: "^https://[^/]+$",
              maxLength: 255,
            }),
          },
          closed,
        ),
        Type.Object(
          { step: Type.Literal("reserve"), requestId, evidence },
          closed,
        ),
        Type.Object(
          { step: Type.Literal("consume"), requestId, reservation, evidence },
          closed,
        ),
        Type.Object({ step: Type.Literal("access-ended"), requestId }, closed),
        // Why the host leaves an offered merge waiting. An older Hub refuses
        // the step and the page says only that the merge is in line.
        Type.Object(
          { step: Type.Literal("waiting"), requestId, reason: waitReason },
          closed,
        ),
        Type.Object(
          {
            step: Type.Literal("settle"),
            requestId,
            reservation,
            outcome: OneOf([
              Type.Object(
                {
                  kind: Type.Literal("merged"),
                  mergeCommitSha: common("gitSha40"),
                },
                closed,
              ),
              Type.Object(
                {
                  kind: Type.Enum(
                    ["refused", "contradicted", "access-ended", "not-sent"],
                    { type: "string" },
                  ),
                },
                closed,
              ),
            ]),
          },
          closed,
        ),
      ]),
    },
    closed,
  ),
  publisherMergeReply: Type.Object(
    {
      kind: Type.Literal("merge.send.reply"),
      v: Type.Literal(1),
      id: common("idToken"),
      replyTo: common("idToken"),
      payload: OneOf([
        Type.Object(
          {
            step: Type.Literal("idle"),
            nextRequestId: Type.Optional(requestId),
          },
          closed,
        ),
        Type.Object({ step: Type.Literal("settled") }, closed),
        Type.Object({ step: Type.Literal("prepare"), target }, closed),
        Type.Object(
          {
            step: Type.Enum(["reserved", "admitted", "verify"], {
              type: "string",
            }),
            reservation,
            target,
          },
          closed,
        ),
      ]),
    },
    closed,
  ),
};
