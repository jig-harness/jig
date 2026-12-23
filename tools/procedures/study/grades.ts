/**
 * The grader's file, held to the packet it was made for. Every item of the
 * packet has one grade and no other item has any. A grade that settles
 * something names its evidence, and one that does not says what is missing
 * ([pilot protocol](../../../docs/procedure-pilot.md) § Grade once, then
 * compare).
 *
 * ```json
 * {"version": 1, "packet": "<the packet's digest>", "grader": "<name>",
 *  "produced_neither_report": true,
 *  "started_at": "<instant>", "finished_at": "<instant>", "minutes": 90,
 *  "observations": [{"item": "o-…", "verdict": "confirmed", "evidence": ["…"]}],
 *  "recommendations": [{"item": "r-…", "verdict": "unknown", "evidence": [],
 *                       "reason": "…"}]}
 * ```
 */
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { type Infer, matches, s } from "../../../plugin/shared/shapes.ts";
import { isoFromMs, parseMs } from "../../../plugin/shared/time.ts";
import { digestOf } from "../canonical.ts";
import { type SanitizePolicy, sanitizeText } from "../sanitize.ts";
import { badField } from "../store/records.ts";
import type { KeyItem, PacketKey } from "./packet.ts";

const closed = { additionalProperties: false } as const;
const words = () =>
  s.string({ minLength: 1, maxLength: 2_000, pattern: "\\S" });

const itemGrade = s.object(
  {
    item: words(),
    verdict: s.enum(["confirmed", "refuted", "unknown"] as const),
    evidence: s.array(words(), { maxItems: 32 }),
    /** Why nothing settles it. */
    reason: s.optional(words()),
    /** Another recommendation of the same group that asks for the same. */
    same_as: s.optional(words()),
  },
  closed,
);

const gradesShape = s.object(
  {
    version: s.literal(1),
    packet: s.string({ pattern: "^[0-9a-f]{64}$" }),
    grader: words(),
    produced_neither_report: s.literal(true),
    started_at: words(),
    finished_at: words(),
    minutes: s.number({ minimum: 0 }),
    observations: s.array(itemGrade, { maxItems: 20_000 }),
    recommendations: s.array(itemGrade, { maxItems: 20_000 }),
  },
  closed,
);

export type ItemGrade = Infer<typeof itemGrade>;
export type Grades = Infer<typeof gradesShape>;
export type Verdict = ItemGrade["verdict"];

export type GradesCode =
  | "invalid-grades"
  | "other-packet"
  | "other-grader"
  | "incomplete-grades";

const MINUTE_MS = 60_000;

/** What is wrong with the grades' times; `null` when they can be so. */
function timeProblem(
  grades: Grades,
  nowMs: number,
  packetAtMs: number,
): string | null {
  const [started, finished] = [grades.started_at, grades.finished_at].map(
    parseMs,
  ) as [number, number];
  if (!Number.isFinite(started) || !Number.isFinite(finished))
    return "started_at and finished_at must be instants, such as 2026-01-02T03:04:05Z";
  if (finished < started) return "it finished before it started";
  if (started < packetAtMs)
    return "it started before the packet it grades was made";
  if (finished > nowMs) return "it finishes in the future";
  return grades.minutes > Math.ceil((finished - started) / MINUTE_MS)
    ? "the minutes spent are more than lie between its start and its end"
    : null;
}

/** Why one grade does not say what its verdict needs; `null` when it does. */
function gradeProblem({
  item,
  verdict,
  evidence,
  reason,
}: ItemGrade): string | null {
  if (verdict === "unknown")
    return reason === undefined || reason.trim() === ""
      ? `${item} is unknown and gives no reason`
      : null;
  return evidence.length === 0 || evidence.every((one) => one.trim() === "")
    ? `${item} is ${verdict} and names no evidence`
    : null;
}

/** Why the graded items are not exactly those of the packet's list; `null` when they are. */
function coverProblem(
  items: readonly KeyItem[],
  graded: readonly ItemGrade[],
): string | null {
  const wanted = new Set(items.map(({ item }) => item));
  const seen = new Set<string>();
  for (const { item } of graded) {
    if (!wanted.has(item)) return `${item} is no item of this list`;
    if (seen.has(item)) return `${item} is graded twice`;
    seen.add(item);
  }
  const missing = [...wanted].filter((item) => !seen.has(item));
  return missing.length === 0
    ? null
    : `${missing.length} without a grade: ${missing.slice(0, 5).join(", ")}`;
}

/** Why a grade may not name another as the same; `null` when each may. */
function sameProblem(
  items: readonly KeyItem[],
  graded: readonly ItemGrade[],
): string | null {
  const groups = new Map(items.map(({ item, group }) => [item, group]));
  const grades = new Map(graded.map((grade) => [grade.item, grade]));
  for (const { item, verdict, same_as: other } of graded) {
    if (other === undefined) continue;
    const named = grades.get(other);
    if (named === undefined || other === item)
      return `${item} is the same as ${other}, which is no other item of this list`;
    if (groups.get(other) !== groups.get(item))
      return `${item} and ${other} are about different causes or cases`;
    if (named.same_as !== undefined)
      return `${item} names ${other}, which itself names another`;
    if (named.verdict !== verdict)
      return `${item} and ${other} are the same and graded differently`;
  }
  return null;
}

/** The first rule the grades of one list break; `null` when they keep them all. */
const listProblem = (
  items: readonly KeyItem[],
  graded: readonly ItemGrade[],
): string | null =>
  coverProblem(items, graded) ??
  graded.map(gradeProblem).find((problem) => problem !== null) ??
  sameProblem(items, graded);

/** Read `raw` as the grades of the packet that `key` belongs to, made by the study's `grader` and finished no earlier than `packetAtMs`. */
export function checkGrades(
  raw: unknown,
  key: PacketKey,
  grader: string,
  nowMs: number,
  packetAtMs: number,
): Outcome<Grades, GradesCode> {
  if (!matches(gradesShape, raw))
    return failed("invalid-grades", badField(gradesShape, raw));
  if (raw.packet !== key.packet)
    return failed(
      "other-packet",
      "the grades name another packet than this study's",
    );
  if (raw.grader !== grader)
    return failed(
      "other-grader",
      `the study names ${grader} as its grader, not ${raw.grader}`,
    );
  const problem = timeProblem(raw, nowMs, packetAtMs);
  if (problem !== null) return failed("invalid-grades", problem);
  if (raw.observations.some((grade) => grade.same_as !== undefined))
    return failed("invalid-grades", "only a recommendation has same_as");
  const lists =
    listProblem(key.observations, raw.observations) ??
    listProblem(key.recommendations, raw.recommendations);
  if (lists !== null) return failed("incomplete-grades", lists);
  return ok({
    ...raw,
    started_at: isoFromMs(parseMs(raw.started_at)),
    finished_at: isoFromMs(parseMs(raw.finished_at)),
  });
}

/** One grade without the grader's evidence or reason. */
export type StoredGrade = Pick<ItemGrade, "item" | "verdict" | "same_as">;

/** The grades of a packet without the text of their evidence or reasons. */
export interface Verdicts {
  version: 1;
  packet: string;
  grader: string;
  produced_neither_report: true;
  started_at: string;
  finished_at: string;
  minutes: number;
  observations: StoredGrade[];
  recommendations: StoredGrade[];
}

/** The durable verdicts, with the digest of the grades as they were first taken. */
export interface StoredGrades extends Verdicts {
  digest: string;
}

/** The grader's evidence and reasons, sanitized, kept apart from the durable verdicts. */
export interface GradeTexts {
  version: 1;
  packet: string;
  observations: {
    item: string;
    evidence: string[];
    reason?: string | undefined;
  }[];
  recommendations: {
    item: string;
    evidence: string[];
    reason?: string | undefined;
  }[];
}

/** The durable verdicts, and the grader's text cleared of what the policy names. */
export function storedGrades(
  grades: Grades,
  policy: SanitizePolicy,
): { grades: StoredGrades; texts: GradeTexts } {
  const clean = (text: string): string => sanitizeText(text, policy).text;
  const verdictOf = ({ item, verdict, same_as }: ItemGrade): StoredGrade =>
    same_as === undefined ? { item, verdict } : { item, verdict, same_as };
  const textOf = ({ item, evidence, reason }: ItemGrade) =>
    reason === undefined
      ? { item, evidence: evidence.map(clean) }
      : { item, evidence: evidence.map(clean), reason: clean(reason) };
  const verdicts: Verdicts = {
    version: 1,
    packet: grades.packet,
    grader: grades.grader,
    produced_neither_report: true,
    started_at: grades.started_at,
    finished_at: grades.finished_at,
    minutes: grades.minutes,
    observations: grades.observations.map(verdictOf),
    recommendations: grades.recommendations.map(verdictOf),
  };
  const texts: GradeTexts = {
    version: 1,
    packet: grades.packet,
    observations: grades.observations.map(textOf),
    recommendations: grades.recommendations.map(textOf),
  };
  return {
    grades: { ...verdicts, digest: digestOf({ verdicts, texts }) },
    texts,
  };
}
