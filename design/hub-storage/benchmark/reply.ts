// What a page reply looks like and its validation with the generated
// contract guards. Validation happens outside any timer.
import {
  isViewerSnapshotReply,
  isWorkListReply,
} from "../../../packages/protocol/src/contract/entry.ts";
import { BenchmarkError } from "./errors.ts";
import type { Grant, PageRow, View } from "./layouts.ts";
import { pageSize, profile } from "./workload.ts";

const cursorOf = (watermark: number, row: PageRow) =>
  Buffer.from(JSON.stringify([watermark, row.sortTuple, row.id])).toString(
    "base64url",
  );

interface ReplyInput {
  readonly view: View;
  readonly grant: Grant;
  readonly position: number;
  readonly total: number;
  readonly watermark: number;
  readonly rows: readonly { id: string; body: unknown }[];
  readonly last: PageRow | undefined;
  readonly sequence: number;
}

/** Build the contract reply of a page and validate it with the generated guards. */
export function checkReply(input: ReplyInput) {
  const { view, grant, position, total, watermark, last, sequence } = input;
  const rows = input.rows.map((r) => ({
    id: r.id,
    body: typeof r.body === "string" ? (JSON.parse(r.body) as unknown) : r.body,
  }));
  const hasMore = total > sequence * pageSize + rows.length;
  const page = {
    limit: pageSize,
    nextCursor: hasMore && last ? cursorOf(watermark, last) : null,
    hasMore,
    watermarkRevision: position,
    totalEstimate: total,
  };
  const common = {
    v: 1,
    id: `r${watermark}-${sequence}`,
    replyTo: `q${watermark}-${sequence}`,
  };
  const grantFields = {
    grantRevision: grant.grantRev,
    grantExpiresAtMs: 9_000_000_000_000,
    scopeDigest: grant.scopeDigest,
    serverTimeMs: Date.now(),
  };
  const reply =
    view === "work"
      ? {
          ...common,
          kind: "work.list",
          payload: { ...grantFields, items: rows.map((r) => r.body), page },
        }
      : {
          ...common,
          kind: "viewer.snapshot",
          payload: {
            ...grantFields,
            cursor: cursorOf(
              watermark,
              last ?? { sortTuple: "", id: "none", body: "" },
            ),
            page,
            streamSeq: position,
            rows: rows.map((r) => r.body),
            inbox: [],
            health: {
              quarantineActive: false,
              activeHosts: profile.hosts,
              degradedSources: [],
              escalatedEffects: 0,
            },
          },
        };
  const valid =
    view === "work" ? isWorkListReply(reply) : isViewerSnapshotReply(reply);
  if (!valid)
    throw new BenchmarkError(
      "reply-invalid",
      `the ${view} reply violates the viewer contract: ${JSON.stringify(reply).slice(0, 400)}`,
    );
}
