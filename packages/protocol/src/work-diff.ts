// Additive browser read. The Hub reads at most 128 KiB from GitHub per
// request and shows the first 40 files and at most 1,000 hunk lines in total.
// A truncated preview can omit files and hunk lines. A null list means the
// diff was unavailable. Existing Work detail replies carry the full totals.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  bool,
  boundedString,
  closed,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  type ReadShape,
  safeInt,
  text,
} from "./rolling-upgrade/shape.ts";

export const WORK_DIFF_BYTES = 128 * 1024;
export const WORK_DIFF_FILES = 40;
export const WORK_DIFF_LINES = 1_000;
export const WORK_DIFF_PATH = "/feed/work/diff";
export const WORK_DIFF_PATH_LENGTH = 4_096;

const id = text(IDENTIFIER_PATTERN);
const path = boundedString(1, WORK_DIFF_PATH_LENGTH);

const FILE = closed(
  { path, binary: bool },
  { oldPath: path, hunk: boundedString(1, WORK_DIFF_BYTES) },
);
const PREVIEW = {
  files: nullable(listOf(FILE, 0, WORK_DIFF_FILES)),
  truncated: bool,
};
const REQUEST = closed({
  kind: literal("work.diff"),
  v: literal(1),
  id,
  payload: closed({ workId: boundedString(1, 256) }),
});
const REPLY = closed({
  kind: literal("work.diff"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    grantRevision: safeInt(1),
    grantExpiresAtMs: safeInt(0),
    scopeDigest: text(DIGEST_PATTERN),
    serverTimeMs: safeInt(0),
    ...PREVIEW,
  }),
});

export type WorkDiffRequest = ReadShape<typeof REQUEST>;
export type WorkDiffReply = ReadShape<typeof REPLY>;
export type WorkDiffPreview = Pick<
  WorkDiffReply["payload"],
  keyof typeof PREVIEW
>;

export const WORK_DIFF_ROUTE = {
  name: "work.diff",
  opIds: [],
  endpoints: (["feed", "auth"] as const).map((listener) => ({
    method: "POST",
    path: WORK_DIFF_PATH,
    listener,
    direction: "client-to-hub",
  })),
  version: 1,
  idempotencyClass: "read-idempotent",
  capabilities: ["work.read"],
  request: {
    kind: "work.diff",
    check: (value: unknown) => REQUEST(value, "work.diff").ok,
  },
  replies: [
    {
      kind: "work.diff",
      check: (value: unknown) => REPLY(value, "work.diff").ok,
    },
  ],
  deliveries: [],
} satisfies RouteBinding;
