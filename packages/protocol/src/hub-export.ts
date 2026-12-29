// Scope: the two calls that export what the Hub has for one viewer, page by
// page (`export.start` and `export.page`), and the fields that each collection
// may hold. A field that is not listed here is in no export: the Hub copies
// only these, and the check of a reply refuses any other. Outside the frozen
// Hub 1.0 contract, so an older Hub answers 404.
import type { RouteBinding } from "./contract/binding-runtime.ts";
import {
  boundedString,
  closed,
  described,
  DIGEST_PATTERN,
  IDENTIFIER_PATTERN,
  listOf,
  literal,
  nullable,
  oneOf,
  type ReadShape,
  safeInt,
  type ShapeReader,
  text,
} from "./rolling-upgrade/shape.ts";

export const EXPORT_START_PATH = "/feed/export/start";
export const EXPORT_PAGE_PATH = "/feed/export/page";
export const MAX_EXPORT_ROWS = 200;

/** The fields of a row. `true` is a value or a list of values, and never an
 * object: what an object holds is listed field by field too. */
export interface ExportFields {
  readonly [field: string]: true | ExportFields;
}

/** Fields by their names, and those that hold an object with its own list. */
const fields = (
  names: string,
  nested: Readonly<Record<string, ExportFields>> = {},
): ExportFields => ({
  ...Object.fromEntries(
    names
      .trim()
      .split(/\s+/)
      .map((name) => [name, true] as const),
  ),
  ...nested,
});

const ISSUE = "trackerInstanceId namespace issueId issueKey";
const ATTEMPT = "workId repoId attempt";

/** What each collection may hold. Text that an agent or a comment wrote, a path
 * and the name of a sign-in are in none of them. */
export const EXPORT_FIELDS = {
  work: fields(
    `workId repoId hostId prNumber issueKey title url state evidenceRevision
    updatedAtMs attempt priority epicId parentIssueId workflowState closedAtMs
    author assignee assigneeId assignees requestedReviewers isDraft issueLabels
    pullLabels commentCount unresolvedThreadCount mergeableState ciStatus
    additions deletions changedFiles blockerKinds mergeReadiness readySinceMs
    readinessExpiresAtMs autoMergeUntilMs openedOutside pausedLane repairRounds`,
    {
      parentIssueRef: fields(ISSUE),
      issueRef: fields(ISSUE),
      blockedBy: fields(ISSUE),
      holds: fields("holdId kind placedBy placedAtMs untilAtMs"),
      mergeTarget: fields(
        "forgeId repoId pullId prNumber headSha baseSha baseRef evidenceRevision",
      ),
      linkedIssues: fields(`${ISSUE} workflowState closedAtMs`),
      linkedPulls: fields(
        "repoId pullId prNumber headSha state evidenceRevision",
      ),
    },
  ),
  attempts: fields(
    `${ATTEMPT} isOpen hostId stage runner model startedAtMs endedAtMs`,
  ),
  results: fields(`${ATTEMPT} outcome pullRepoId pullNumber mergeSha`),
  usage: fields(`${ATTEMPT} coverage`, {
    streams: fields(
      `provider model inputTokens outputTokens cacheReadTokens cacheWriteTokens
      reasoningTokens`,
    ),
    confirmedCost: fields("amountMicros currency"),
  }),
  health: fields(
    `quarantineActive activeHosts degradedSources escalatedEffects
    capacityWaitUntilMs`,
    {
      hubCircuitBreakers: fields("complete", {
        holds: fields("scopeId cause heldSinceAtMs"),
      }),
      sourceBudgetWaits: fields(
        "ownerId repositoryId activity resource limit used retryAtMs",
      ),
      sourceReads: fields("source name state readAtMs"),
      webhookRefusals: fields("total", {
        groups: fields("source event check code status count lastAtMs"),
      }),
      reviewers: fields(
        `repo reviewer waitingHeads lastReportAtMs silentSinceMs
        recoveredAtMs`,
      ),
      hosts: fields(
        `hostId displayName hostKind status lastSeenAtMs ownerLeaseRepos
        activeAttemptCount totalSlots usedSlots availableSlots`,
      ),
    },
  ),
  settings: fields("name value source withheld"),
  teams: fields("team groups machines status revision"),
} as const satisfies Readonly<Record<string, ExportFields>>;

export type ExportCollection = keyof typeof EXPORT_FIELDS;
export const EXPORT_COLLECTIONS = Object.keys(
  EXPORT_FIELDS,
) as readonly ExportCollection[];

/** What no export holds, for whoever reads one. */
export const EXPORT_LEFT_OUT = [
  "secrets",
  "values of settings that hold or name one",
  "tokens",
  "sessions",
  "sign-ins",
  "accounts of agents",
  "prompts",
  "diffs",
  "text of comments and conversations",
  "text that an agent wrote",
  "paths on a machine",
  "receipts",
  "work that ended more than 14 days ago",
  "attempts whose agent never started",
] as const;

const isValue = (value: unknown) =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/** A row of these fields and no other. */
function fieldsOnly(
  listed: ExportFields,
): ShapeReader<Readonly<Record<string, unknown>>> {
  const holds = (value: unknown, allowed: true | ExportFields): boolean =>
    Array.isArray(value)
      ? value.every((one) => !Array.isArray(one) && holds(one, allowed))
      : isValue(value) ||
        (allowed !== true &&
          Object.entries(value as object).every(
            ([field, held]) =>
              Object.hasOwn(allowed, field) &&
              holds(held, allowed[field] ?? true),
          ));
  const one = { type: ["string", "number", "boolean", "null"] };
  /** A value, or a list of such values, as `holds` reads it. */
  const heldBy = (allowed: true | ExportFields) => {
    const kinds = allowed === true ? [one] : [one, schemaOf(allowed)];
    return { anyOf: [...kinds, { type: "array", items: { anyOf: kinds } }] };
  };
  const schemaOf = (allowed: ExportFields): Record<string, unknown> => ({
    type: "object",
    properties: Object.fromEntries(
      Object.entries(allowed).map(([field, nested]) => [field, heldBy(nested)]),
    ),
    additionalProperties: false,
  });
  return described(
    (value, at) =>
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      holds(value, listed)
        ? { ok: true, value: value as Readonly<Record<string, unknown>> }
        : { ok: false, at },
    () => schemaOf(listed),
  );
}

const rows = Object.fromEntries(
  EXPORT_COLLECTIONS.map((collection) => [
    collection,
    closed({
      collection: literal(collection),
      row: fieldsOnly(EXPORT_FIELDS[collection]),
    }),
  ]),
);

const exportRow = described<{
  readonly collection: ExportCollection;
  readonly row: Readonly<Record<string, unknown>>;
}>(
  (value, at) => {
    const named =
      typeof value === "object" && value !== null && "collection" in value
        ? String(value.collection)
        : "";
    const read = Object.hasOwn(rows, named) ? rows[named] : undefined;
    return read ? read(value, at) : { ok: false, at };
  },
  () => ({ oneOf: Object.values(rows).map((one) => one.schema?.() ?? {}) }),
);
export type ExportRow = ReadShape<typeof exportRow>;

/** What the Hub could not read, because a row that it keeps is damaged: one
 * attempt of a work item, all attempts of it, or a whole collection. */
const leftOut = closed(
  {},
  {
    workId: text(/^.{1,512}$/),
    attempt: safeInt(1),
    collection: oneOf(EXPORT_COLLECTIONS),
  },
);
export type LeftOut = ReadShape<typeof leftOut>;

/** Rows that the token may not read, although it may read the work they are of:
 * their collection, the right it lacks, and for which repositories. */
const withheld = closed({
  collection: literal("usage"),
  needs: literal("health.read"),
  repositories: listOf(boundedString(3, 256), 1, 500),
});
export type Withheld = ReadShape<typeof withheld>;

const id = text(IDENTIFIER_PATTERN);
const cursor = text(/^[A-Za-z0-9_-]{1,4096}$/);
const collections = listOf(
  oneOf(EXPORT_COLLECTIONS),
  1,
  EXPORT_COLLECTIONS.length,
);
/** The grant that an answer was made under. */
const GRANT = {
  exportId: id,
  grantRevision: safeInt(1),
  grantExpiresAtMs: safeInt(0),
  scopeDigest: text(DIGEST_PATTERN),
  serverTimeMs: safeInt(0),
};

const START_REQUEST = closed({
  kind: literal("export.start"),
  v: literal(1),
  id,
  /** Left out, all that the token may read. */
  payload: closed({}, { collections }),
});
export type ExportStartRequest = ReadShape<typeof START_REQUEST>;

const START_REPLY = closed({
  kind: literal("export.start"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed(
    {
      ...GRANT,
      collections,
      leftOut: listOf(oneOf(EXPORT_LEFT_OUT)),
      nextCursor: cursor,
    },
    /** Absent if nothing that was asked for is withheld. */
    { withheld: listOf(withheld, 1, 1) },
  ),
});
export type ExportStartReply = ReadShape<typeof START_REPLY>;

const PAGE_REQUEST = closed({
  kind: literal("export.page"),
  v: literal(1),
  id,
  payload: closed({ cursor }),
});
export type ExportPageRequest = ReadShape<typeof PAGE_REQUEST>;

const PAGE_REPLY = closed({
  kind: literal("export.page"),
  v: literal(1),
  id,
  replyTo: id,
  payload: closed({
    ...GRANT,
    rows: listOf(exportRow, 0, MAX_EXPORT_ROWS),
    leftOut: listOf(leftOut, 0, MAX_EXPORT_ROWS),
    /** Null on the last page. */
    nextCursor: nullable(cursor),
  }),
});
export type ExportPageReply = ReadShape<typeof PAGE_REPLY>;

function exportRoute<const Name extends "export.start" | "export.page">(
  name: Name,
  path: string,
  request: ShapeReader<unknown>,
  reply: ShapeReader<unknown>,
) {
  return {
    name,
    opIds: [],
    endpoints: [
      { method: "POST", path, listener: "feed", direction: "client-to-hub" },
    ],
    version: 1,
    idempotencyClass: "read-idempotent",
    capabilities: ["hub.export"],
    request: {
      kind: name,
      check: (value) => request(value, name).ok,
      schema: request.schema,
    },
    replies: [
      {
        kind: name,
        check: (value) => reply(value, name).ok,
        schema: reply.schema,
      },
    ],
    deliveries: [],
  } as const satisfies RouteBinding;
}

export const EXPORT_ROUTES = {
  "export.start": exportRoute(
    "export.start",
    EXPORT_START_PATH,
    START_REQUEST,
    START_REPLY,
  ),
  "export.page": exportRoute(
    "export.page",
    EXPORT_PAGE_PATH,
    PAGE_REQUEST,
    PAGE_REPLY,
  ),
} as const;
