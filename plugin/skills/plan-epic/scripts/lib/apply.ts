/**
 * Execute a changeset against the tracker. Always recomputed from a FRESH
 * snapshot, never from the file a human looked at, so a relation or state
 * that moved in between is diffed again rather than written blind; the
 * approval digest then refuses any approval whose rows no longer match.
 *
 * Order: relations (removals, then additions) → priorities → closures → the
 * plan section. The plan section is written only once no approval row is
 * outstanding, so the rendered plan never describes closures or priorities
 * the tracker does not have yet, and it is written after the relations it
 * mirrors: those relations are read back first, and a planned edge the
 * tracker does not hold stops the run instead of being rendered.
 *
 * The tracker port offers no transaction, so between the read and the last
 * write the guarantee covers what the epic held at the read. Before each
 * write, `Revalidator` reads what the write touches again and compares it
 * with the approved snapshot; each write the run completes advances that
 * expected state by that mutation alone, and the target is read back and
 * checked against it. A difference the mutation does not explain stops the
 * run (exit 3 with what was written and what is left); it never becomes the
 * new baseline. Timestamps are never compared: they move with every write
 * and cannot tell this run's write from another's, so the check compares the
 * fields the planner reads.
 */

import { byCode } from "./order.ts";
import { DriftError } from "./drift.ts";
import { Defect } from "../../../../shared/errors.ts";
import { currentMs, isoFromMs } from "../../../../shared/time.ts";
import type { PoolIssue } from "../../../do-item/scripts/lib/tracker/port.ts";
import {
  computeChangeset,
  liveEdges,
  type PlannedRun,
  plannedRun,
} from "./changeset.ts";
import {
  assertNotStarted,
  MoveRefusedError,
  openFollowUp,
  type MoveRun,
  runMove,
} from "./move.ts";
import { effectivePlan, type PlacedReport, placedReport } from "./placement.ts";
import { DEFAULT_SCOPE, type PlanEpicScope } from "./settings.ts";
import {
  type Changeset,
  type Plan,
  type Row,
  type Snapshot,
  isTerminal,
  knownIdentifierStates,
} from "./model.ts";
import { checkPlan, PlanError } from "./plan.ts";
import { liveRenderHash, readStamp, spliceSection } from "./render.ts";
import {
  fetchSnapshot,
  type PlanTracker,
  type ReadContext,
} from "./tracker-read.ts";

export interface ApplyResult {
  applied: Row[];
  pendingApproval: Row[];
  residue: Row[];
  digest: string;
  /**
   * Set when `applied` is non-empty but the epic-level audit comment itself
   * failed to post. Unlike a row, a failed comment does not show up as
   * residue: `computeChangeset` diffs the tracker's actual state, and by the
   * time this fires every mutation in `applied` has already landed there, so
   * a retry recomputes `toRun` as empty and this branch never runs again.
   * `null` means the comment posted (or nothing was applied, so none was
   * owed).
   */
  auditCommentError: string | null;
  /** The children added after planning, each with whether it was assessed and whether it stands alone. */
  placed: PlacedReport[];
  /** Whether the section this run wrote leaves out the rows still awaiting approval. */
  provisional: boolean;
}

export { DriftError, MoveRefusedError };

/**
 * The epic's `## Execution Plan` section was written, and the tracker saved it
 * in a form whose canonical render hash does not match the stamp just written.
 * Stopping here prevents an infinite rewrite loop.
 */
export class RenderVerificationError extends Error {
  readonly epic: string;
  readonly expectedRender: string;
  readonly actualRender: string | null;
  readonly stampPresent: boolean;
  constructor(opts: {
    epic: string;
    expectedRender: string;
    actualRender: string | null;
    stampPresent: boolean;
  }) {
    super(
      `the Execution Plan section written to ${opts.epic} (render=${opts.expectedRender}) was changed by the tracker on save and read back as ${
        opts.actualRender === null
          ? opts.stampPresent
            ? "untrustworthy (text after the stamp, or the Planned line, was altered)"
            : "untrustworthy (stamp or section header missing/altered)"
          : opts.actualRender === opts.expectedRender
            ? "untrustworthy (stamp metadata altered)"
            : `render=${opts.actualRender}`
      }; stopping instead of retrying`,
    );
    this.name = "RenderVerificationError";
    this.epic = opts.epic;
    this.expectedRender = opts.expectedRender;
    this.actualRender = opts.actualRender;
    this.stampPresent = opts.stampPresent;
  }
}

export class PartialApplyError extends Error {
  readonly applied: Row[];
  /** Rows whose write returned but whose read-back failed: written, not verified. */
  readonly unverified: Row[];
  readonly digest: string;
  readonly auditCommentError: string | null;
  constructor(
    cause: unknown,
    applied: Row[],
    digestText: string,
    auditCommentError: string | null,
    unverified: Row[] = [],
  ) {
    super(
      `apply stopped after ${applied.length} row(s): ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.applied = applied;
    this.unverified = unverified;
    this.digest = digestText;
    this.auditCommentError = auditCommentError;
  }
}

const ORDER: Record<Row["op"]["op"], number> = {
  removeRelation: 0,
  addBlocks: 1,
  setPriority: 2,
  close: 3,
  move: 4,
  renderPlan: 5,
};

/** What the planner reads of one issue. */
interface Fingerprint {
  stateName: string;
  stateType: string;
  priority: number;
  /** `undefined` when the approved read did not carry a size (an issue outside the epic). */
  size: string | null | undefined;
  labels: string[];
}

const sameList = (a: string[], b: string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * The expected state of every issue a write touches, started from the
 * approved snapshot and advanced by each write this run completes.
 */
class Revalidator {
  private readonly tracker: PlanTracker;
  private readonly epic: string;
  private readonly expected = new Map<string, Fingerprint>();
  /** Expected relations of a child, as sorted `type:key` words. Absent for an issue outside the epic. */
  private readonly relations = new Map<string, string[]>();
  private readonly closed = new Map<
    string,
    "done" | "canceled" | "duplicate"
  >();
  private readonly closeNames: Record<
    "done" | "canceled" | "duplicate",
    string
  >;
  /** Issues this run wrote a priority or a state of: a label-kept facet or state moves their labels too. */
  private readonly rewritten = new Set<string>();
  /** Children this run moved out of the epic. */
  private readonly moved = new Set<string>();

  constructor(tracker: PlanTracker, snap: Snapshot) {
    this.tracker = tracker;
    this.epic = snap.epic.identifier;
    this.closeNames = snap.settings.closeStates;
    const remember = (
      key: string,
      state: { name: string; type: string },
      priority: number,
      labels: string[],
      size: string | null | undefined,
    ) =>
      this.expected.set(key, {
        stateName: state.name,
        stateType: state.type,
        priority,
        size,
        labels: [...labels].sort(byCode),
      });
    remember(
      snap.epic.identifier,
      snap.epic.state,
      snap.epic.priority,
      snap.epic.labels,
      undefined,
    );
    for (const c of snap.children) {
      remember(c.identifier, c.state, c.priority, c.labels, c.size);
      this.relations.set(
        c.identifier,
        [
          ...c.relations.map((r) => `${r.type}:${r.other.identifier}`),
          ...c.inverseRelations.map((r) =>
            r.type === "blocks"
              ? `blocked_by:${r.other.identifier}`
              : `duplicated_by:${r.other.identifier}`,
          ),
        ].sort(byCode),
      );
    }
    for (const [key, state] of knownIdentifierStates(snap))
      if (!this.expected.has(key)) {
        const ref = snap.children
          .flatMap((c) => [...c.relations, ...c.inverseRelations])
          .find((r) => r.other.identifier === key)?.other;
        remember(key, state, ref?.priority ?? 0, ref?.labels ?? [], undefined);
      }
  }

  /** The state an issue had when it was read for the baseline. */
  stateOf(key: string): { name: string; type: string } | undefined {
    const e = this.expected.get(key);
    return e === undefined
      ? undefined
      : { name: e.stateName, type: e.stateType };
  }

  /** Whether the relations of `key` are tracked (it is a child of the epic). */
  tracks(key: string): boolean {
    return this.relations.has(key);
  }

  /** An issue outside the snapshot, read once before the first write: its state is the baseline. */
  async adopt(key: string): Promise<void> {
    if (this.expected.has(key)) return;
    const issue = await this.tracker.poolIssue(key);
    if (issue === null) throw new PlanError(`${key}: no such issue`);
    this.expected.set(key, {
      stateName: issue.state.name,
      stateType: issue.state.type,
      priority: issue.priority,
      size: undefined,
      labels: [...issue.labels].sort(byCode),
    });
  }

  private addRelation(key: string, word: string): void {
    const list = this.relations.get(key);
    if (list !== undefined && !list.includes(word))
      this.relations.set(key, [...list, word].sort(byCode));
  }

  private dropRelation(key: string, word: string): void {
    const list = this.relations.get(key);
    if (list !== undefined)
      this.relations.set(
        key,
        list.filter((w) => w !== word),
      );
  }

  /** The state a close leaves: terminal, with a duplicate relation for a duplicate. */
  private advanceClose(o: Extract<Row["op"], { op: "close" }>): void {
    this.closed.set(o.issue, o.as);
    this.rewritten.add(o.issue);
    if (o.as === "duplicate" && o.duplicateOf !== undefined) {
      this.addRelation(o.issue, `duplicate:${o.duplicateOf}`);
      this.addRelation(o.duplicateOf, `duplicated_by:${o.issue}`);
    }
  }

  advance(row: Row): void {
    const o = row.op;
    switch (o.op) {
      case "addBlocks":
        this.addRelation(o.from, `blocks:${o.to}`);
        this.addRelation(o.to, `blocked_by:${o.from}`);
        return;
      case "removeRelation":
        this.dropRelation(o.from, `blocks:${o.to}`);
        this.dropRelation(o.to, `blocked_by:${o.from}`);
        return;
      case "setPriority": {
        this.rewritten.add(o.issue);
        const e = this.expected.get(o.issue);
        if (e !== undefined) e.priority = o.to;
        return;
      }
      case "close":
        this.advanceClose(o);
        return;
      case "move":
        this.moved.add(o.issue);
        this.addRelation(o.issue, `related:${this.epic}`);
        return;
      case "renderPlan":
        return;
    }
  }

  /** The keys whose state a row's write touches, to be read before and after it. */
  static touched(row: Row): string[] {
    const o = row.op;
    switch (o.op) {
      case "addBlocks":
      case "removeRelation":
        return [o.from, o.to];
      case "setPriority":
        return [o.issue];
      case "close":
        return o.duplicateOf === undefined
          ? [o.issue]
          : [o.issue, o.duplicateOf];
      case "move":
        return "epic" in o.to ? [o.issue, o.to.epic] : [o.issue];
      case "renderPlan":
        return [];
    }
  }

  /** Read `keys` again and stop at the first difference from what is expected. */
  async verify(keys: string[], when: string): Promise<void> {
    for (const key of [...new Set(keys)]) await this.verifyOne(key, when);
  }

  private async verifyOne(key: string, when: string): Promise<void> {
    const expected = this.expected.get(key);
    if (expected === undefined) return;
    const issue = await this.tracker.poolIssue(key);
    if (issue === null)
      throw new DriftError(`${key} can no longer be read (${when})`);
    const differs = this.fieldDifferences(key, issue, expected);
    const relations = this.relations.get(key);
    if (relations !== undefined) {
      const found = (await this.tracker.listRelations(key))
        .map((r) => `${r.type}:${r.issue}`)
        .sort(byCode);
      if (!sameList(found, relations)) differs.push("relations");
    }
    if (differs.length > 0)
      throw new DriftError(
        `${key} differs from what the plan was proposed against, ${when}: ${differs.join(", ")}. Nothing further was written; propose again`,
      );
  }

  /** What differs between a fresh read of `key` and what is expected of it, field by field. */
  private fieldDifferences(
    key: string,
    issue: PoolIssue,
    expected: Fingerprint,
  ): string[] {
    const differs: string[] = [];
    const state = this.stateDifference(key, issue, expected);
    if (state !== null) differs.push(state);
    if (issue.priority !== expected.priority)
      differs.push(
        `priority (expected ${expected.priority}, found ${issue.priority})`,
      );
    if (expected.size !== undefined && issue.size !== expected.size)
      differs.push(
        `size (expected ${expected.size ?? "none"}, found ${issue.size ?? "none"})`,
      );
    if (
      !this.rewritten.has(key) &&
      !sameList([...issue.labels].sort(byCode), expected.labels)
    )
      differs.push("labels");
    return differs;
  }

  private stateDifference(
    key: string,
    issue: PoolIssue,
    expected: Fingerprint,
  ): string | null {
    const as = this.closed.get(key);
    if (as !== undefined) {
      const landed =
        issue.state.name === this.closeNames[as] ||
        issue.state.type === (as === "done" ? "completed" : as);
      return isTerminal({ name: issue.state.name, type: issue.state.type }) &&
        landed
        ? null
        : `state (expected ${this.closeNames[as]}, found ${issue.state.name})`;
    }
    return issue.state.name !== expected.stateName ||
      issue.state.type !== expected.stateType
      ? `state (expected ${expected.stateName}, found ${issue.state.name})`
      : null;
  }

  /**
   * Every edge the plan keeps wired, read back from the tracker before the
   * plan section mirrors it: the relations held at the approved read, less
   * the removals and plus the additions of this run. An edge the tracker does
   * not hold stops the run.
   */
  async verifyEdges(snap: Snapshot, plan: Plan, rows: Row[]): Promise<void> {
    for (const [holder, words] of this.wordsByHolder(snap, plan, rows)) {
      const held = new Set(
        (await this.tracker.listRelations(holder)).map(
          (r) => `${r.type}:${r.issue}`,
        ),
      );
      const missing = words.find((word) => !held.has(word));
      if (missing !== undefined)
        throw new DriftError(
          `${holder} should hold ${missing} but the tracker does not have it when read back; the plan section is not rendered over it`,
        );
    }
  }

  /**
   * The epic itself, read again before its description is written: its own
   * fields as approved, and its set of children as the snapshot listed them.
   * A child added or removed since the approved read stops the run like any
   * other mismatch.
   */
  async verifyEpic(snap: Snapshot): Promise<void> {
    const key = snap.epic.identifier;
    await this.verify([key], "before the plan section is written");
    const now = (await this.tracker.listChildren(key))
      .map((c) => c.identifier)
      .sort(byCode);
    const approved = snap.children
      .map((c) => c.identifier)
      .filter((c) => !this.moved.has(c))
      .sort(byCode);
    if (!sameList(now, approved))
      throw new DriftError(
        `the children of ${key} differ from what the plan was proposed against, before the plan section is written. Nothing further was written; propose again`,
      );
  }

  /**
   * The relation words each tracked child should hold for the edges still
   * wired. A pair the plan holds as a conflict has no native relation, so
   * none is expected of it.
   */
  private wordsByHolder(
    snap: Snapshot,
    plan: Plan,
    rows: Row[],
  ): Map<string, string[]> {
    const conflicts = new Set(
      plan.edges
        .filter((e) => e.kind === "conflict")
        .map((e) => `${e.from}>${e.to}`),
    );
    const wired = new Set(
      liveEdges(snap)
        .map((e) => `${e.from}>${e.to}`)
        .filter((k) => !conflicts.has(k)),
    );
    for (const r of rows) {
      if (r.op.op === "addBlocks") wired.add(`${r.op.from}>${r.op.to}`);
      if (r.op.op === "removeRelation") wired.delete(`${r.op.from}>${r.op.to}`);
    }
    const byChild = new Map<string, string[]>();
    for (const edge of wired) {
      const [from, to] = edge.split(">") as [string, string];
      const holder = this.tracks(from) ? from : to;
      if (!this.tracks(holder)) continue;
      const word = holder === from ? `blocks:${to}` : `blocked_by:${from}`;
      byChild.set(holder, [...(byChild.get(holder) ?? []), word]);
    }
    return byChild;
  }
}

/**
 * The rows this run writes, in order: what needs no approval, plus the
 * approved rest. The section is written once nothing awaits approval, or
 * provisionally (its render leaves the awaiting rows out).
 */
export function rowsToRun(
  cs: Changeset,
  approved: boolean,
  provisional: boolean,
): Row[] {
  const gated = cs.rows.filter((r) => r.needsApproval);
  return cs.rows
    .filter((r) => !r.needsApproval || approved)
    .filter(
      (r) =>
        r.op.op !== "renderPlan" ||
        approved ||
        provisional ||
        gated.length === 0,
    )
    .sort((a, b) => ORDER[a.op.op] - ORDER[b.op.op]);
}

/**
 * Resolve every target BEFORE running any row: a mistyped key must fail
 * here, before the batch starts, not partway through it. A new blocker never
 * lands on a finished issue.
 */
/** Every move's child is checked before the run's first write, so a child that has started stops the whole run, not just its own move. */
async function assertMovesNotStarted(
  tracker: PlanTracker,
  toRun: Row[],
  move: MoveRun,
): Promise<void> {
  for (const { op } of toRun) {
    if (op.op !== "move") continue;
    await assertNotStarted(tracker, op.issue, move);
    if ("epic" in op.to) await openFollowUp(tracker, op.to.epic, op.issue);
  }
}

async function resolveTargets(
  tracker: PlanTracker,
  guard: Revalidator,
  snap: Snapshot,
  toRun: Row[],
  move: MoveRun,
): Promise<void> {
  const states = knownIdentifierStates(snap);
  const newBlockerEndpoints = new Set<string>();
  for (const row of toRun)
    if (row.op.op === "addBlocks") {
      newBlockerEndpoints.add(row.op.from);
      newBlockerEndpoints.add(row.op.to);
    }
  for (const row of toRun)
    for (const key of Revalidator.touched(row)) await guard.adopt(key);
  await assertMovesNotStarted(tracker, toRun, move);
  for (const key of newBlockerEndpoints) {
    const state = states.get(key) ?? guard.stateOf(key);
    if (state !== undefined && isTerminal(state))
      throw new PlanError(
        `${key}: cannot wire a blocker onto a finished issue (${state.name})`,
      );
  }
}

type Stamp = NonNullable<ReturnType<typeof readStamp>>;

/** The description state captured when a `renderPlan` row is written. */
interface WrittenRender {
  row: Row;
  beforeDescription: string;
  expectedStamp: Stamp;
}

/** What `writeRows` got done: rows verified, rows written whose read-back failed, and what stopped it. */
interface Written {
  applied: Row[];
  unverified: Row[];
  writtenRender: WrittenRender | null;
  failure: { error: unknown } | null;
}

/** Write the rows in order, each checked before and after; stops at the first failure. */
async function writeRows(
  tracker: PlanTracker,
  snap: Snapshot,
  plan: Plan,
  guard: Revalidator,
  toRun: Row[],
  move: MoveRun,
): Promise<Written> {
  const applied: Row[] = [];
  const unverified: Row[] = [];
  let writtenRender: WrittenRender | null = null;
  for (const row of toRun) {
    let written = false;
    let beforeDescription = "";
    try {
      const keys = Revalidator.touched(row);
      await guard.verify(keys, "before the write");
      if (row.op.op === "renderPlan") {
        await guard.verifyEdges(snap, plan, applied);
        await guard.verifyEpic(snap);
      }
      await runOp(
        tracker,
        snap,
        row,
        move,
        () => {
          written = true;
        },
        (desc) => {
          beforeDescription = desc;
        },
      );
      written = true;
      guard.advance(row);
      await guard.verify(keys, "when read back after the write");
      const expectedStamp =
        row.op.op === "renderPlan" ? readStamp(row.op.markdown) : null;
      if (row.op.op === "renderPlan" && expectedStamp === null)
        throw new Defect(
          `renderPlan for ${snap.epic.identifier} produced no readable stamp`,
        );
      applied.push(row);
      if (expectedStamp !== null)
        writtenRender = { row, beforeDescription, expectedStamp };
    } catch (e) {
      // A write that returned but could not be read back landed: it is
      // reported as written, unverified, never dropped.
      if (written) unverified.push(row);
      return { applied, unverified, writtenRender, failure: { error: e } };
    }
  }
  return { applied, unverified, writtenRender, failure: null };
}

function stampMatchesMetadata(
  expected: Stamp,
  afterStamp: ReturnType<typeof readStamp>,
): boolean {
  return (
    afterStamp !== null &&
    afterStamp.version === expected.version &&
    afterStamp.planned === expected.planned &&
    afterStamp.structure === expected.structure &&
    afterStamp.render === expected.render
  );
}

/**
 * Whether the tracker dropped the write: the plan section still carries the
 * stamp it had before (other parts of the description may have been
 * normalised), or, with no stamp to compare, the whole text is unchanged.
 */
function droppedWrite(before: string, after: string): boolean {
  const b = readStamp(before);
  const a = readStamp(after);
  if (b === null || a === null) return before === after;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * When a `renderPlan` row was written, confirm that what the tracker saved
 * still hashes to the stamp just written. A tracker that silently dropped the
 * write (leaving the pre-write description untouched) is left to the residue
 * check; one that saved the section in a form canonicalization cannot
 * reconcile stops here with a distinct failure so retries cannot loop.
 */
function renderVerificationFailure(
  epic: string,
  afterDescription: string,
  written: WrittenRender,
): RenderVerificationError | null {
  const expected = written.expectedStamp;
  const afterStamp = readStamp(afterDescription);
  const afterHash = liveRenderHash(afterDescription);
  const stampPresent = stampMatchesMetadata(expected, afterStamp);
  if (stampPresent && afterHash === expected.render) return null;
  if (
    !stampPresent &&
    droppedWrite(written.beforeDescription, afterDescription)
  )
    return null;
  return new RenderVerificationError({
    epic,
    expectedRender: expected.render,
    actualRender: afterHash,
    stampPresent,
  });
}

function remainingRows(
  after: Changeset,
  hold: { approved: boolean; holding: boolean },
): Row[] {
  return after.rows.filter(
    (r) =>
      hold.approved ||
      (!r.needsApproval && !(hold.holding && r.op.op === "renderPlan")),
  );
}

/** Read the epic again, verify any rendered section, and list the rows that still differ. */
async function residueAfter(
  tracker: PlanTracker,
  epicKey: string,
  plan: Plan,
  ctx: ReadContext,
  now: () => number,
  hold: { approved: boolean; holding: boolean },
  writtenRender: WrittenRender | null,
): Promise<{ residue: Row[]; renderError: RenderVerificationError | null }> {
  const afterSnap = await fetchSnapshot(tracker, epicKey, {
    ...ctx,
    nowMs: now(),
  });
  const after = (): Row[] =>
    remainingRows(
      computeChangeset(afterSnap, plan, now(), {
        scope: ctx.scope ?? DEFAULT_SCOPE,
      }),
      hold,
    );
  if (writtenRender !== null) {
    const renderError = renderVerificationFailure(
      epicKey,
      afterSnap.epic.description,
      writtenRender,
    );
    return { residue: after(), renderError };
  }
  return { residue: after(), renderError: null };
}

/** One row in the audit comment. */
function auditLine(r: Row): string {
  return `- \`${r.key}\` — ${"reason" in r.op ? r.op.reason.split("\n")[0] : ""}`;
}

/** The audit comment's text. */
function auditBody(
  applied: Row[],
  unverified: Row[],
  verified: boolean,
  approvedDigest: string | null,
  nowMs: number,
): string {
  return [
    "**/jig:plan-epic applied**",
    "",
    verified
      ? `Last verified: ${isoFromMs(nowMs)}`
      : `Applied at: ${isoFromMs(nowMs)} — verification incomplete`,
    "",
    ...applied.map(auditLine),
    ...(unverified.length === 0
      ? []
      : [
          "",
          "Written, unverified (the read-back failed or did not match what was written; check each in the tracker):",
          "",
          ...unverified.map(auditLine),
        ]),
    ...(approvedDigest === null
      ? []
      : ["", `Approval digest: \`${approvedDigest}\``]),
  ].join("\n");
}

/** The rows still differing after the run, or the error that kept them from being verified. */
async function residueCheck(
  tracker: PlanTracker,
  epicKey: string,
  plan: Plan,
  ctx: ReadContext,
  now: () => number,
  hold: { approved: boolean; holding: boolean },
  writtenRender: WrittenRender | null,
): Promise<{
  residue: Row[];
  renderError: RenderVerificationError | null;
  error: { error: unknown } | null;
}> {
  try {
    const result = await residueAfter(
      tracker,
      epicKey,
      plan,
      ctx,
      now,
      hold,
      writtenRender,
    );
    return { ...result, error: null };
  } catch (e) {
    return { residue: [], renderError: null, error: { error: e } };
  }
}

/**
 * Post the audit comment for the rows that landed. A failure must not hide
 * completed mutations: the caller still needs `applied` and the digest to
 * know what landed, so it comes back as text.
 */
async function postAudit(
  tracker: PlanTracker,
  snap: Snapshot,
  audit: {
    applied: Row[];
    unverified: Row[];
    verified: boolean;
    approvedDigest: string | null;
    nowMs: number;
  },
): Promise<string | null> {
  if (audit.applied.length === 0 && audit.unverified.length === 0) return null;
  try {
    await tracker.postComment(
      snap.epic.identifier,
      auditBody(
        audit.applied,
        audit.unverified,
        audit.verified,
        audit.approvedDigest,
        audit.nowMs,
      ),
    );
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** Reconcile applied, unverified and stopping error after post-write checks. */
function settleWriteOutcome(
  written: Written,
  check: {
    residue: Row[];
    renderError: RenderVerificationError | null;
    error: { error: unknown } | null;
  } | null,
): {
  applied: Row[];
  unverified: Row[];
  residue: Row[];
  stopped: { error: unknown } | null;
} {
  const renderError = check?.renderError ?? null;
  const renderRow =
    renderError !== null ? (written.writtenRender?.row ?? null) : null;
  const applied =
    renderRow === null
      ? written.applied
      : written.applied.filter((r) => r !== renderRow);
  const unverified =
    renderRow === null
      ? written.unverified
      : [...written.unverified, renderRow];
  const verificationError =
    renderError !== null ? { error: renderError } : (check?.error ?? null);
  return {
    applied,
    unverified,
    residue: check?.residue ?? [],
    stopped: written.failure ?? verificationError,
  };
}

/** The changeset the plan makes against the live epic, once the plan fits it and the approval, if any, matches it. */
function approvedChangeset(
  snap: Snapshot,
  plan: Plan,
  approve: string | null,
  scope: PlanEpicScope,
  now: () => number,
): PlannedRun {
  const problems = checkPlan(snap, plan, scope);
  if (problems.length > 0 && approve !== null)
    // The approval followed a proposal the plan fitted: a plan that no longer
    // fits means the epic moved since, which is drift, not a mistake in the plan.
    throw new DriftError(
      `approval ${approve}: the epic moved since it was proposed and plan.json no longer fits it; propose again:\n- ${problems.join("\n- ")}`,
    );
  if (problems.length > 0)
    throw new PlanError(
      `plan.json does not fit the live epic:\n- ${problems.join("\n- ")}`,
    );
  const planned = plannedRun(snap, plan, scope, now(), approve !== null);
  if (approve !== null && approve !== planned.digest)
    throw new DriftError(
      `approval ${approve} does not match the current changeset (${planned.digest}): the epic or the plan moved since it was proposed; propose again`,
    );
  return planned;
}

export async function applyPlan(
  tracker: PlanTracker,
  epicKey: string,
  plan: Plan,
  approve: string | null,
  ctx: ReadContext,
  now: () => number = currentMs,
): Promise<ApplyResult> {
  const snap = await fetchSnapshot(tracker, epicKey, { ...ctx, nowMs: now() });
  const scope = ctx.scope ?? DEFAULT_SCOPE;
  const planned = approvedChangeset(snap, plan, approve, scope, now);
  const { digest: d, gated, provisional, run } = planned;
  const approved = approve !== null;
  const toRun = rowsToRun(run, approved, provisional);
  const guard = new Revalidator(tracker, snap);
  const moveRun: MoveRun = { digest: d, startEvidence: ctx.startEvidence };
  await resolveTargets(tracker, guard, snap, toRun, moveRun);

  const written = await writeRows(
    tracker,
    snap,
    effectivePlan(snap, plan, provisional ? gated : []),
    guard,
    toRun,
    moveRun,
  );
  // Verify before claiming verification in the audit comment. A failed read
  // still needs an audit of rows that landed before the failure.
  const check =
    written.failure === null
      ? await residueCheck(
          tracker,
          epicKey,
          plan,
          ctx,
          now,
          { approved, holding: !approved && gated.length > 0 },
          written.writtenRender,
        )
      : null;
  const settled = settleWriteOutcome(written, check);
  const auditCommentError = await postAudit(tracker, snap, {
    applied: settled.applied,
    unverified: settled.unverified,
    verified: settled.stopped === null && settled.residue.length === 0,
    approvedDigest: approved ? d : null,
    nowMs: now(),
  });
  if (settled.stopped !== null)
    throw new PartialApplyError(
      settled.stopped.error,
      settled.applied,
      d,
      auditCommentError,
      settled.unverified,
    );
  return {
    applied: settled.applied,
    pendingApproval: approved ? [] : gated,
    residue: settled.residue,
    digest: d,
    auditCommentError,
    placed: placedReport(snap, plan),
    provisional,
  };
}

/**
 * Three remote effects, none of them atomic together; a retry after a
 * partial failure must not lose or double any of them:
 *
 * 1. The reason comment goes BEFORE the closure. State first, then comment,
 *    would let the state update succeed and the comment fail, and the row
 *    would vanish from every FUTURE changeset (`computeChangeset` skips a
 *    closure once the child is terminal), permanently losing the promised
 *    audit trail. Posting the comment first means the row keeps
 *    regenerating, and the comment keeps being retried alongside it, until
 *    the terminal state lands; the cost is at most one duplicate comment on
 *    the rare retry.
 * 2. The duplicate relation, unless the snapshot (read at the top of this
 *    run, so a genuine retry sees whatever the earlier attempt already
 *    created) shows it.
 * 3. The state change LAST: it is what makes the row stop regenerating, so
 *    nothing here may be skipped once it lands.
 */
async function runClose(
  tracker: PlanTracker,
  snap: Snapshot,
  o: Extract<Row["op"], { op: "close" }>,
  landed: () => void = () => undefined,
): Promise<void> {
  await tracker.postComment(
    o.issue,
    `Closed as **${snap.settings.closeStates[o.as]}** by \`/jig:plan-epic\` on ${snap.epic.identifier}: ${o.reason}`,
  );
  landed();
  if (o.as === "duplicate" && o.duplicateOf !== undefined) {
    const already = snap.children
      .find((c) => c.identifier === o.issue)
      ?.relations.some(
        (r) => r.type === "duplicate" && r.other.identifier === o.duplicateOf,
      );
    if (!already) await tracker.relate(o.issue, "duplicate", o.duplicateOf);
  }
  await tracker.transition(o.issue, o.as);
}

/**
 * Splice into the description as it is NOW, not as the snapshot saw it: a
 * human edit OUTSIDE the section in between must survive. But the section
 * this row's approval showed was read from `snap`, at the very top of the
 * run; if a person edits the section ITSELF in that window, the live splice
 * would overwrite what they just wrote with no further check. Recompute the
 * same splice against `snap`'s own description and refuse when the live
 * splice's `removed` text has since diverged.
 */
async function runRender(
  tracker: PlanTracker,
  snap: Snapshot,
  o: Extract<Row["op"], { op: "renderPlan" }>,
  onBeforeWrite: (beforeDescription: string) => void = () => undefined,
): Promise<void> {
  const expected = spliceSection(snap.epic.description, o.markdown);
  const live = await tracker.getIssue(snap.epic.identifier);
  if (live === null)
    throw new DriftError(`${snap.epic.identifier} can no longer be read`);
  const beforeDescription = live.description ?? "";
  const current = spliceSection(beforeDescription, o.markdown);
  if (current.removed.trim() !== expected.removed.trim())
    throw new DriftError(
      "the Execution Plan section changed since this row was computed; re-propose to see the new text",
    );
  onBeforeWrite(beforeDescription);
  await tracker.updateIssue(snap.epic.identifier, {
    description: current.description,
  });
}

async function runOp(
  tracker: PlanTracker,
  snap: Snapshot,
  row: Row,
  move: MoveRun,
  landed: () => void = () => undefined,
  onBeforeRender: (beforeDescription: string) => void = () => undefined,
): Promise<void> {
  const o = row.op;
  switch (o.op) {
    case "close":
      return runClose(tracker, snap, o, landed);
    case "removeRelation":
      await tracker.unrelate(o.from, "blocks", o.to);
      return;
    case "addBlocks":
      await tracker.relate(o.from, "blocks", o.to);
      return;
    case "setPriority":
      await tracker.updateIssue(o.issue, { priority: o.to });
      return;
    case "move":
      return runMove(tracker, snap, o, move, landed);
    case "renderPlan":
      return runRender(tracker, snap, o, onBeforeRender);
    default: {
      const never: never = o;
      throw new Defect(`unknown op ${JSON.stringify(never)}`);
    }
  }
}
