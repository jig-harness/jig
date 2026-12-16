/**
 * The evidence file (`recurring-rework-evidence/v1`) and its boundary check.
 *
 * One rule runs through it: a field that is **missing** was not collected and
 * is unknown; `null`, `[]` or `0` was collected and has not happened. Parsing
 * keeps that difference (`undefined` against `null`) for every later step.
 * Every problem is named by the field at fault, and all are reported at once.
 */
import { isRecord } from "../../lib/record.ts";
import { parseMs } from "../../plugin/shared/time.ts";

export const SCHEMA = "recurring-rework-evidence/v1";

export interface Conflict {
  at: number;
  cause?: string;
}
export interface Edit {
  path: string;
  at: number;
  removed: string[];
  added: string[];
}
export interface Change {
  id: string;
  workload: string;
  scope: string;
  owner: string;
  started: number;
  /** null while the change is open. */
  ended: number | null;
  outcome: "merged" | "closed" | "open";
  conflicts?: Conflict[];
  rounds?: number;
  interventions?: number;
  /** null: no review was asked for. */
  reviewRequestedAt?: number | null;
  /** null: nobody has answered yet. */
  firstAnswerAt?: number | null;
  edits?: Edit[];
  /** null: collected, and it reverts nothing. */
  reverts?: { change: string; reason: string } | null;
  repairs?: string;
}
export interface Decision {
  finding: string;
  act: "stop" | "resume";
  at: number;
  by: string;
  reason: string;
}
export interface Pending {
  id: string;
  scope: string;
  kind: "pickup" | "drive" | "conflict-repair" | "merge" | "follow-up";
  repairs?: string;
}
export interface Evidence {
  observed: { from: number; to: number }[];
  cut: number;
  changes: Change[];
  owners: Record<string, string>;
  decisions: Decision[];
  pending: Pending[];
}

type Raw = Record<string, unknown>;

/** Reads one value at a time, noting what is wrong and where. */
class Reader {
  readonly errors: string[] = [];
  private readonly instants: [string, number][] = [];

  bad(where: string, why: string): undefined {
    this.errors.push(`${where}: ${why}`);
    return undefined;
  }
  text(v: unknown, where: string): string | undefined {
    if (typeof v === "string" && v !== "") return v;
    return this.bad(where, "must be a non-empty string");
  }
  count(v: unknown, where: string): number | undefined {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0) return v;
    return this.bad(where, "must be a whole number, 0 or more");
  }
  instant(v: unknown, where: string): number | undefined {
    const ms = typeof v === "string" ? parseMs(v) : Number.NaN;
    if (Number.isNaN(ms)) return this.bad(where, "is not an ISO 8601 instant");
    this.instants.push([where, ms]);
    return ms;
  }
  /** A collected-or-missing instant: missing is unknown, null is "none". */
  nullableInstant(v: unknown, where: string): number | null | undefined {
    return v === null ? null : this.instant(v, where);
  }
  list(v: unknown, where: string): unknown[] {
    if (Array.isArray(v)) return v;
    this.bad(where, "must be a list");
    return [];
  }
  object(v: unknown, where: string): Raw | undefined {
    if (isRecord(v)) return v;
    return this.bad(where, "must be an object");
  }
  oneOf<T extends string>(
    v: unknown,
    allowed: readonly T[],
    where: string,
  ): T | undefined {
    const hit = allowed.find((a) => a === v);
    return hit ?? this.bad(where, `must be one of ${allowed.join(", ")}`);
  }
  /** Every instant read so far must not come after `cut`. */
  checkCut(cut: number): void {
    for (const [where, ms] of this.instants)
      if (ms > cut) this.bad(where, "is after the cut: evidence ends there");
  }
}

function readLines(r: Reader, v: unknown, where: string): string[] {
  return r
    .list(v, where)
    .filter((h, i): h is string =>
      typeof h === "string"
        ? true
        : !!r.bad(`${where}[${i}]`, "must be a line hash string"),
    );
}

function readEdit(r: Reader, v: unknown, where: string): Edit[] {
  const o = r.object(v, where);
  if (!o) return [];
  const path = r.text(o.path, `${where}.path`);
  const at = r.instant(o.at, `${where}.at`);
  const removed = readLines(r, o.removed, `${where}.removed`);
  const added = readLines(r, o.added, `${where}.added`);
  return path !== undefined && at !== undefined
    ? [{ path, at, removed, added }]
    : [];
}

function readConflict(r: Reader, v: unknown, where: string): Conflict[] {
  const o = r.object(v, where);
  const at = o && r.instant(o.at, `${where}.at`);
  if (!o || at === undefined) return [];
  if (o.cause === undefined) return [{ at }];
  const cause = r.text(o.cause, `${where}.cause`);
  return cause === undefined ? [] : [{ at, cause }];
}

function readReverts(r: Reader, v: unknown, where: string): Change["reverts"] {
  if (v === null) return null;
  const o = r.object(v, where);
  const change = o && r.text(o.change, `${where}.change`);
  const reason = o && r.text(o.reason, `${where}.reason`);
  return change && reason ? { change, reason } : undefined;
}

/** A collected field, or undefined when the file does not carry it. */
function field<T>(
  o: Raw,
  key: string,
  read: (v: unknown) => T | undefined,
): T | undefined {
  return o[key] === undefined ? undefined : read(o[key]);
}

/** The fields a collector may leave out; a missing one stays missing. */
function readCollected(r: Reader, o: Raw, where: string): Partial<Change> {
  const at = (key: string) => `${where}.${key}`;
  const list = <T>(key: string, one: (v: unknown, w: string) => T[]) =>
    field(o, key, (v) =>
      r.list(v, at(key)).flatMap((x, i) => one(x, `${at(key)}[${i}]`)),
    );
  const found = {
    conflicts: list("conflicts", (v, w) => readConflict(r, v, w)),
    edits: list("edits", (v, w) => readEdit(r, v, w)),
    rounds: field(o, "rounds", (v) => r.count(v, at("rounds"))),
    interventions: field(o, "interventions", (v) =>
      r.count(v, at("interventions")),
    ),
    reviewRequestedAt: field(o, "review_requested_at", (v) =>
      r.nullableInstant(v, at("review_requested_at")),
    ),
    firstAnswerAt: field(o, "first_answer_at", (v) =>
      r.nullableInstant(v, at("first_answer_at")),
    ),
    reverts: field(o, "reverts", (v) => readReverts(r, v, at("reverts"))),
    repairs: field(o, "repairs", (v) => r.text(v, at("repairs"))),
  };
  return Object.fromEntries(
    Object.entries(found).filter(([, v]) => v !== undefined),
  );
}

/** The end of a change must fit its outcome and come after its start. */
function checkEnd(r: Reader, c: Change, where: string): void {
  const at = `${where}.ended`;
  if (c.ended !== null && c.ended < c.started) r.bad(at, "is before started");
  if (c.outcome === "open" && c.ended !== null)
    r.bad(at, "must be null while the outcome is open");
  if (c.outcome !== "open" && c.ended === null)
    r.bad(at, `must be an instant once the outcome is ${c.outcome}`);
}

/** Everything collected about a change happened while it was being made. */
function checkLifetime(r: Reader, c: Change, where: string): void {
  const events: [string, number | null | undefined][] = [
    ["review_requested_at", c.reviewRequestedAt],
    ["first_answer_at", c.firstAnswerAt],
    ...(c.conflicts ?? []).map((k, i): [string, number] => [
      `conflicts[${i}].at`,
      k.at,
    ]),
    ...(c.edits ?? []).map((e, i): [string, number] => [
      `edits[${i}].at`,
      e.at,
    ]),
  ];
  // An end before the start is reported once, by the end.
  if (c.ended !== null && c.ended < c.started) return;
  for (const [field, at] of events) {
    if (typeof at !== "number") continue;
    if (at < c.started) r.bad(`${where}.${field}`, "is before started");
    if (c.ended !== null && at > c.ended)
      r.bad(`${where}.${field}`, "is after ended");
  }
}

/** The order of a change's own instants. */
function checkOrder(r: Reader, c: Change, where: string): void {
  checkEnd(r, c, where);
  checkLifetime(r, c, where);
  const { reviewRequestedAt: asked, firstAnswerAt: answered } = c;
  if (
    typeof asked === "number" &&
    typeof answered === "number" &&
    answered < asked
  )
    r.bad(`${where}.first_answer_at`, "is before review_requested_at");
  if (asked === null && typeof answered === "number")
    r.bad(
      `${where}.first_answer_at`,
      "answers a review that was not requested",
    );
}

function readChange(r: Reader, v: unknown, where: string): Change | undefined {
  const o = r.object(v, where);
  if (!o) return undefined;
  const required = {
    id: r.text(o.id, `${where}.id`),
    workload: r.text(o.workload, `${where}.workload`),
    scope: r.text(o.scope, `${where}.scope`),
    owner: r.text(o.owner, `${where}.owner`),
    started: r.instant(o.started, `${where}.started`),
    ended: r.nullableInstant(o.ended, `${where}.ended`),
    outcome: r.oneOf(
      o.outcome,
      ["merged", "closed", "open"],
      `${where}.outcome`,
    ),
  };
  if (Object.values(required).some((x) => x === undefined)) return undefined;
  const change = { ...(required as Change), ...readCollected(r, o, where) };
  checkOrder(r, change, where);
  return change;
}

function readDecision(r: Reader, v: unknown, where: string): Decision[] {
  const o = r.object(v, where);
  if (!o) return [];
  const finding = r.text(o.finding, `${where}.finding`);
  const act = r.oneOf(o.act, ["stop", "resume"], `${where}.act`);
  const at = r.instant(o.at, `${where}.at`);
  const by = r.text(o.by, `${where}.by`);
  const reason = r.text(o.reason, `${where}.reason`);
  return finding && act && at !== undefined && by && reason
    ? [{ finding, act, at, by, reason }]
    : [];
}

function readPending(r: Reader, v: unknown, where: string): Pending[] {
  const o = r.object(v, where);
  if (!o) return [];
  const id = r.text(o.id, `${where}.id`);
  const scope = r.text(o.scope, `${where}.scope`);
  const kind = r.oneOf(
    o.kind,
    ["pickup", "drive", "conflict-repair", "merge", "follow-up"],
    `${where}.kind`,
  );
  const repairs =
    o.repairs === undefined ? undefined : r.text(o.repairs, `${where}.repairs`);
  if (!id || !scope || !kind) return [];
  return [repairs ? { id, scope, kind, repairs } : { id, scope, kind }];
}

/** Check a parsed evidence file; the errors name each field at fault. */
export function parseEvidence(raw: unknown): {
  evidence?: Evidence;
  errors: string[];
} {
  const r = new Reader();
  const o = r.object(raw, "evidence");
  if (!o) return { errors: r.errors };
  if (o.schema !== SCHEMA) r.bad("schema", `must be ${SCHEMA}`);
  const cut = r.instant(o.cut, "cut");
  const observed = r.list(o.observed, "observed").flatMap((v, i) => {
    const w = r.object(v, `observed[${i}]`);
    const from = w && r.instant(w.from, `observed[${i}].from`);
    const to = w && r.instant(w.to, `observed[${i}].to`);
    if (from === undefined || to === undefined) return [];
    if (to <= from) r.bad(`observed[${i}].to`, "must be after from");
    return [{ from, to }];
  });
  const changes = r
    .list(o.changes, "changes")
    .flatMap((c, i) => readChange(r, c, `changes[${i}]`) ?? []);
  const seen = new Set<string>();
  changes.forEach((c, i) => {
    if (seen.has(c.id)) r.bad(`changes[${i}].id`, `duplicate id ${c.id}`);
    seen.add(c.id);
  });
  const owners: Record<string, string> = {};
  for (const [scope, owner] of Object.entries(
    o.owners === undefined ? {} : (r.object(o.owners, "owners") ?? {}),
  )) {
    const name = r.text(owner, `owners.${scope}`);
    if (name) owners[scope] = name;
  }
  const decisions = r
    .list(o.decisions ?? [], "decisions")
    .flatMap((d, i) => readDecision(r, d, `decisions[${i}]`));
  const pending = r
    .list(o.pending ?? [], "pending")
    .flatMap((p, i) => readPending(r, p, `pending[${i}]`));
  if (cut !== undefined) r.checkCut(cut);
  if (r.errors.length > 0 || cut === undefined) return { errors: r.errors };
  return {
    evidence: { observed, cut, changes, owners, decisions, pending },
    errors: [],
  };
}
