/**
 * Epic acceptance verdict and waiver comments as the tracker port's
 * `issueComments` gives them, for the reconciler's acceptance tests.
 */
import {
  encodeEpicAcceptanceMeta,
  type EpicVerdict,
} from "../../../../packages/harness/src/shared/epic-closure.ts";
import { isoFromMs, parseMs } from "../../time.ts";
import type { CommentFact } from "../../tracker/port.ts";

const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
const WRITER = { login: "maintainer", host: DIGEST("c") };
const EPIC_KEY = "#1";
const BASE_MS = parseMs("2026-12-01T00:00:00.000Z");

/** A verdict comment body: report, metadata envelope, then the verdict marker. */
function verdictBody(
  verdict: EpicVerdict,
  options: { key?: string; at?: string; withMeta?: boolean } = {},
): string {
  const meta =
    options.withMeta === false
      ? ""
      : `${encodeEpicAcceptanceMeta(
          {
            key: options.key ?? EPIC_KEY,
            writer: WRITER,
            at: options.at ?? "2026-12-01T00:00:00.000Z",
          },
          {
            verdict,
            epicDescHash: DIGEST("a"),
            baseHead: "0123456789abcdef",
            childWatermark: DIGEST("b"),
            children: {
              completed: ["#2"],
              abandoned: [],
              open: [],
              personTails: [],
              ordinaryTails: [],
            },
            statusEntries: { plan: null, roadmap: null },
            manualOps: false,
          },
        )}\n`;
  return `Acceptance report.\n\n${meta}<!-- epic-acceptance-verdict: ${verdict} -->`;
}

/** The comment `n` minutes after the first, by a verified repository writer unless `fields` say otherwise. */
export function comment(
  body: string,
  minute: number,
  fields: Partial<CommentFact> = {},
): CommentFact {
  return {
    id: `c${minute}`,
    body,
    createdAt: isoFromMs(BASE_MS + minute * 60_000),
    trusted: true,
    authorRepositoryWriter: true,
    ...fields,
  };
}

/** A verdict comment at `minute`, with its metadata unless `withMeta` is false. */
export function verdictComment(
  verdict: EpicVerdict,
  minute: number,
  fields: Partial<CommentFact> & { withMeta?: boolean; key?: string } = {},
): CommentFact {
  const { withMeta, key, ...rest } = fields;
  return comment(
    verdictBody(verdict, {
      at: isoFromMs(BASE_MS + minute * 60_000),
      ...(withMeta === undefined ? {} : { withMeta }),
      ...(key === undefined ? {} : { key }),
    }),
    minute,
    rest,
  );
}

/** A recorded waiver comment at `minute`. */
export function waiverComment(
  minute: number,
  fields: Partial<CommentFact> = {},
): CommentFact {
  return comment(
    "Epic closure accepted in <https://example.com/issues/1#reply>.\n\n<!-- jig:epic-waiver -->",
    minute,
    fields,
  );
}
