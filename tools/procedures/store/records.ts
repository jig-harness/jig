/**
 * The records the store accepts. Each arrives as `unknown` and is read with
 * the shared shapes: closed objects, bounded sizes, instants in one form.
 * Text that redaction would change, or that holds a token in a known vendor's
 * form, is refused (`unsanitized`), so no address, account identifier or such
 * token reaches the store.
 *
 * Reports (`report.ts`) never hold raw logs; the only free text kept is
 * sanitized and short, and the long text (claims, recommendations, judge
 * reasons) lives in bundles that expire.
 */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { scanCredentials } from "../../../plugin/shared/credential-grammar.ts";
import { redactStrings } from "../../../plugin/shared/redact.ts";
import {
  type Infer,
  matches,
  type Shape,
  s,
} from "../../../plugin/shared/shapes.ts";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { checkCapture } from "../../outcome-check/handoff.ts";
import {
  HandoffRecordError,
  parseHandoff,
} from "../../outcome-check/record.ts";
import { sha256Hex } from "./identity.ts";

export type RecordCode =
  | "invalid-record"
  | "unsupported-version"
  | "unsanitized"
  | "digest-mismatch"
  | "duplicate-finding-id";

const MAX_TEXT = 2_000;
const MAX_BUNDLE = 200_000;
const label = () => s.string({ pattern: "^[A-Za-z0-9._:/#@+=-]{1,128}$" });
const text = (maxLength = MAX_TEXT) => s.string({ minLength: 1, maxLength });
const digest = () => s.string({ pattern: "^[0-9a-f]{64}$" });
const instant = () =>
  s.string({
    pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$",
  });
const closed = <const P extends Record<string, Shape>>(properties: P) =>
  s.object(properties, { additionalProperties: false });
const list = <S extends Shape>(item: S, maxItems = 200, minItems = 0) =>
  s.array(item, { maxItems, minItems });
const micro = () => s.integer({ minimum: 0, maximum: 1_000_000_000_000 });
const coverage = () => s.enum(["complete", "partial", "unavailable"] as const);
const arm = () => s.enum(["check", "judge"] as const);

const attemptFields = {
  study: digest(),
  instance: label(),
  case: label(),
  arm: arm(),
  number: s.integer({ minimum: 1, maximum: 1000 }),
};

const manifestInput = closed({
  id: label(),
  reader: label(),
  readerVersion: label(),
  repository: label(),
  revision: label(),
  scope: text(),
  observedAt: instant(),
  content: s.nullable(digest()),
  required: s.boolean(),
  coverage: coverage(),
  gap: s.nullable(text()),
});

const studyCase = closed({
  instance: label(),
  case: label(),
  cohort: s.enum(["ordinary", "incident", "control"] as const),
  basis: s.enum(["event-verified", "simulated", "not-applicable"] as const),
  base: label(),
  head: label(),
  headCommitTime: instant(),
  snapshot: digest(),
  inputs: list(manifestInput, 64, 1),
});

const studyShape = closed({
  version: s.literal(1),
  type: s.literal("study"),
  repository: label(),
  protocol: closed({ reference: text(), digest: digest() }),
  sealedAt: instant(),
  sources: list(closed({ name: label(), revision: label() }), 32),
  instances: list(
    closed({
      instance: label(),
      definition: digest(),
      assets: list(closed({ path: text(), digest: digest() }), 200),
      settings: digest(),
      input: digest(),
      profile: digest(),
    }),
    16,
    1,
  ),
  cases: list(studyCase, 2000, 1),
  exclusions: list(
    closed({ instance: label(), case: label(), reason: text() }),
    2000,
  ),
});

const bundleShape = closed({
  version: s.literal(1),
  type: s.literal("bundle"),
  study: digest(),
  digest: digest(),
  at: instant(),
  content: s.string({ minLength: 0, maxLength: MAX_BUNDLE }),
});

const reservationShape = closed({
  version: s.literal(1),
  type: s.literal("reservation"),
  ...attemptFields,
  startedAt: instant(),
  reservedMicroUsd: micro(),
});

const findingShape = closed({
  id: label(),
  kind: label(),
  scope: text(),
  cause: text(200),
  evidence: list(label(), 64, 1),
  claim: text(),
  recommendation: text(),
});

const checkReportShape = closed({
  version: s.literal(1),
  case: label(),
  status: s.enum(["complete", "incomplete"] as const),
  findings: list(findingShape, 100),
});

const judgeReportShape = closed({
  version: s.literal(1),
  case: label(),
  status: s.enum(["complete", "incomplete"] as const),
  dispositions: list(
    closed({
      id: label(),
      decision: s.enum(["confirm", "uncertain", "dismiss"] as const),
      evidence: list(label(), 64, 1),
      reason: text(),
    }),
    100,
  ),
  additions: list(findingShape, 100),
});

const settlementShape = closed({
  version: s.literal(1),
  type: s.literal("settlement"),
  ...attemptFields,
  outcome: s.enum(["complete", "incomplete"] as const),
  reason: s.nullable(text()),
  finishedAt: instant(),
  elapsedMs: s.integer({ minimum: 0, maximum: 86_400_000 }),
  chargeMicroUsd: s.nullable(micro()),
  report: s.optional(s.nullable(s.union([checkReportShape, judgeReportShape]))),
  checkReportDigest: s.optional(s.nullable(digest())),
});

const reconciliationShape = closed({
  version: s.literal(1),
  type: s.literal("reconciliation"),
  ...attemptFields,
  at: instant(),
  chargeMicroUsd: micro(),
});

const dispositionShape = closed({
  version: s.literal(1),
  type: s.literal("disposition"),
  finding: label(),
  observation: closed({ ...attemptFields, finding: label() }),
  decision: s.enum(["accepted", "rejected", "deferred"] as const),
  reason: text(),
  date: instant(),
  revisit: text(),
});

const revisitShape = closed({
  version: s.literal(1),
  type: s.literal("revisit"),
  finding: label(),
  metAt: instant(),
  evidence: list(text(), 32, 1),
});

const windowShape = closed({ from: instant(), to: instant() });

/** The delivery goal `parseHandoff` reads, held to the store's own bounds. */
const goalShape = closed({
  effect: text(),
  scope: text(),
  baseline: closed({
    value: s.number(),
    unit: text(100),
    window: windowShape,
  }),
  direction: s.enum(["increase", "decrease"] as const),
  regressionTolerance: s.number(),
  comparisonWindow: windowShape,
  owner: text(200),
  dueDate: instant(),
  reconsider: list(text(), 32, 1),
});

const interventionShape = closed({
  version: s.literal(1),
  type: s.literal("intervention"),
  finding: label(),
  intervention: closed({
    repository: label(),
    change: text(200),
    at: instant(),
  }),
  goal: goalShape,
  correctedRevision: label(),
  requiredProbes: list(label(), 32, 1),
  reopening: text(),
});

const recheckShape = closed({
  version: s.literal(1),
  type: s.literal("recheck"),
  intervention: text(400),
  at: instant(),
  revision: label(),
  scope: text(),
  source: s.enum(["live", "historical-replay"] as const),
  coverage: coverage(),
  gap: s.nullable(text()),
  probes: list(
    closed({
      probe: label(),
      result: s.enum(["pass", "fail", "cause-found"] as const),
      evidence: list(text(), 32, 1),
    }),
    32,
  ),
  measurement: s.optional(
    closed({
      value: s.number(),
      unit: text(100),
      window: windowShape,
      comparable: s.boolean(),
      reason: s.optional(text()),
    }),
  ),
});

const SHAPES = {
  study: studyShape,
  bundle: bundleShape,
  reservation: reservationShape,
  settlement: settlementShape,
  reconciliation: reconciliationShape,
  disposition: dispositionShape,
  revisit: revisitShape,
  intervention: interventionShape,
  recheck: recheckShape,
} as const;

export type StudyRecord = Infer<typeof studyShape>;
export type BundleRecord = Infer<typeof bundleShape>;
export type ReservationRecord = Infer<typeof reservationShape>;
export type SettlementRecord = Infer<typeof settlementShape>;
export type ReconciliationRecord = Infer<typeof reconciliationShape>;
export type DispositionRecord = Infer<typeof dispositionShape>;
export type RevisitRecord = Infer<typeof revisitShape>;
export type InterventionRecord = Infer<typeof interventionShape>;
export type RecheckRecord = Infer<typeof recheckShape>;
export type CheckReport = Infer<typeof checkReportShape>;
export type JudgeReport = Infer<typeof judgeReportShape>;
export type ReportedFinding = Infer<typeof findingShape>;
export type StudyCase = Infer<typeof studyCase>;
export type ManifestInput = Infer<typeof manifestInput>;

export type ParsedRecord =
  | StudyRecord
  | BundleRecord
  | ReservationRecord
  | SettlementRecord
  | ReconciliationRecord
  | DispositionRecord
  | RevisitRecord
  | InterventionRecord
  | RecheckRecord;

/** Keys whose string values are instants, written in one canonical form. */
const INSTANT_KEYS = new Set([
  "at",
  "startedAt",
  "finishedAt",
  "sealedAt",
  "headCommitTime",
  "observedAt",
  "date",
  "metAt",
  "from",
  "to",
  "dueDate",
]);

function canonicalInstants(value: unknown, key?: string): unknown {
  if (typeof value === "string" && key !== undefined && INSTANT_KEYS.has(key)) {
    const ms = parseMs(value);
    return Number.isFinite(ms) ? isoFromMs(ms) : value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalInstants(item));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        canonicalInstants(item, name),
      ]),
    );
  return value;
}

/** The first instant field that names no real moment, or null. */
function badInstant(value: unknown, key?: string): string | null {
  if (typeof value === "string" && key !== undefined && INSTANT_KEYS.has(key))
    return Number.isFinite(parseMs(value)) ? null : key;
  if (value === null || typeof value !== "object") return null;
  for (const [name, item] of Object.entries(value)) {
    const bad = badInstant(item, Array.isArray(value) ? undefined : name);
    if (bad !== null) return bad;
  }
  return null;
}

/** The first property of an object shape that `value` does not fit. */
export function badField(shape: Shape, value: unknown): string {
  const schema = shape.schema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  const fields = (value ?? {}) as Record<string, unknown>;
  for (const key of schema.required ?? [])
    if (!Object.hasOwn(fields, key)) return `${key} is missing`;
  for (const [key, item] of Object.entries(fields)) {
    const propertySchema = schema.properties?.[key];
    if (propertySchema === undefined)
      return `${key} is not a field of this record`;
    if (!matches({ schema: propertySchema as never }, item))
      return `${key} is malformed`;
  }
  return "the record does not fit its shape";
}

function invalid(type: string, why: string) {
  return failed("invalid-record" as const, `${type} record: ${why}`);
}

/** What an input says of its coverage that its gap or content denies, or null. */
function inputProblem(
  input: StudyRecord["cases"][number]["inputs"][number],
): string | null {
  if ((input.coverage === "complete") !== (input.gap === null))
    return "needs a gap exactly when its coverage is not complete";
  return (input.coverage === "unavailable") === (input.content === null)
    ? null
    : "needs null content exactly when it was unavailable";
}

/** What is wrong with one case of a study sealed at `sealedAt`, or null. */
function caseProblem(
  item: StudyRecord["cases"][number],
  sealedAt: string,
): string | null {
  if (item.headCommitTime > sealedAt)
    return "has a head committed after the study was sealed";
  if (new Set(item.inputs.map((input) => input.id)).size !== item.inputs.length)
    return "repeats an input id";
  for (const input of item.inputs) {
    const problem = inputProblem(input);
    if (problem !== null) return `has an input ${input.id} that ${problem}`;
  }
  return null;
}

function studyProblem(record: StudyRecord): string | null {
  const instances = new Set(record.instances.map((item) => item.instance));
  const seen = new Set<string>();
  for (const item of record.cases) {
    const key = `${item.instance}/${item.case}`;
    if (!instances.has(item.instance))
      return `case ${key} names an undeclared instance`;
    if (seen.has(key)) return `case ${key} appears twice`;
    seen.add(key);
    const problem = caseProblem(item, record.sealedAt);
    if (problem !== null) return `case ${key} ${problem}`;
  }
  for (const item of record.exclusions)
    if (!instances.has(item.instance))
      return `an exclusion names an undeclared instance`;
  return null;
}

function reportProblem(record: SettlementRecord): string | null {
  const report = record.report ?? undefined;
  if (record.outcome === "incomplete") {
    if (record.reason === null) return "an incomplete attempt needs a reason";
  } else if (record.reason !== null)
    return "a complete attempt carries no reason";
  if (
    record.outcome === "complete" &&
    (report === undefined || report.status !== "complete")
  )
    return "a complete attempt needs a complete report";
  if (report === undefined) return null;
  if (report.case !== record.case) return "the report is for another case";
  const check = record.arm === "check";
  if (check !== "findings" in report) return "the report is for the other arm";
  if (
    check &&
    record.checkReportDigest !== undefined &&
    record.checkReportDigest !== null
  )
    return "only a judge carries a check report digest";
  if (!check && record.outcome === "complete" && !record.checkReportDigest)
    return "a judge report names the digest of the check report it was given";
  return null;
}

function duplicateIds(record: SettlementRecord): boolean {
  const report = record.report ?? undefined;
  if (report === undefined) return false;
  const ids = (items: { id: string }[]) =>
    new Set(items.map((item) => item.id)).size !== items.length;
  return "findings" in report
    ? ids(report.findings)
    : ids(report.additions) || ids(report.dispositions);
}

function interventionProblem(record: InterventionRecord): string | null {
  let handoff: ReturnType<typeof parseHandoff>;
  try {
    handoff = parseHandoff({
      version: 1,
      intervention: record.intervention,
      goal: record.goal,
    });
  } catch (error) {
    if (error instanceof HandoffRecordError) return error.message;
    throw error;
  }
  const capture = checkCapture(handoff);
  return capture.valid ? null : capture.problems.join("; ");
}

function recheckProblem(record: RecheckRecord): string | null {
  if ((record.coverage === "complete") !== (record.gap === null))
    return "a gap is stated exactly when coverage is not complete";
  if (
    record.measurement !== undefined &&
    parseMs(record.measurement.window.to) > parseMs(record.at)
  )
    return "the measurement window ends after the recheck";
  return null;
}

function semanticProblem(record: ParsedRecord): string | null {
  switch (record.type) {
    case "study":
      return studyProblem(record);
    case "settlement":
      return reportProblem(record);
    case "intervention":
      return interventionProblem(record);
    case "recheck":
      return recheckProblem(record);
    default:
      return null;
  }
}

/**
 * Whether the text holds a token in a known vendor's form, alone or as a value.
 * The grammar also marks every value named like a secret (`token: string`);
 * those are ordinary source, which a snapshot may hold. What names a value is
 * blanked first, so a token in one stands alone and one look finds it.
 */
function holdsToken(text: string): boolean {
  const unnamed = text.replace(/[=:"'`]|\b(?:bearer|basic)\b/gi, " ");
  return scanCredentials(unnamed).spans.some(
    ({ what }) => what.kind === "token",
  );
}

const withoutToken = (text: string): string =>
  holdsToken(text) ? "<redacted>" : text;

/** Far past any record's shape, and far short of what recursion can walk. */
const MAX_DEPTH = 32;

/** Whether the value nests past the bound, looked for without recursion. */
function tooDeep(value: unknown): boolean {
  const pending: [unknown, number][] = [[value, 0]];
  for (;;) {
    const next = pending.pop();
    if (next === undefined) return false;
    const [item, depth] = next;
    if (item === null || typeof item !== "object") continue;
    if (depth >= MAX_DEPTH) return true;
    for (const child of Object.values(item)) pending.push([child, depth + 1]);
  }
}

/** Read one versioned record from untrusted JSON. */
export function parseRecord(raw: unknown): Outcome<ParsedRecord, RecordCode> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    return invalid("the", "a record is a JSON object");
  const fields = raw as Record<string, unknown>;
  if (fields.version !== 1)
    return failed("unsupported-version", "a record names version 1");
  const type = fields.type;
  if (typeof type !== "string" || !Object.hasOwn(SHAPES, type))
    return invalid(
      "the",
      `type must be one of ${Object.keys(SHAPES).join(", ")}`,
    );
  const shape: Shape = SHAPES[type as keyof typeof SHAPES];
  if (tooDeep(raw)) return invalid(type, "it nests too deeply");
  if (JSON.stringify(redactStrings(raw, withoutToken)) !== JSON.stringify(raw))
    return failed(
      "unsanitized",
      `${type} record: text that redaction would change`,
    );
  const normal = canonicalInstants(raw);
  if (!matches(shape, normal)) return invalid(type, badField(shape, normal));
  const undated = badInstant(normal);
  if (undated !== null) return invalid(type, `${undated} is not an instant`);
  const record = normal as ParsedRecord;
  if (record.type === "bundle" && sha256Hex(record.content) !== record.digest)
    return failed(
      "digest-mismatch",
      "bundle record: the digest is not the content's",
    );
  if (record.type === "settlement" && duplicateIds(record))
    return failed(
      "duplicate-finding-id",
      "settlement record: a finding id is repeated",
    );
  const problem = semanticProblem(record);
  if (problem !== null) return invalid(type, problem);
  return ok(record);
}
