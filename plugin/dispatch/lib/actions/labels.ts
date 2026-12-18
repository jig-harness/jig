/**
 * The projection: after the plan, each pull request the dispatcher manages
 * gets the state label its ledger maps to (`labels.ts`), and the receipt
 * says what was written. A pull request is managed when it was read for a
 * ledger and carries one, or carries a label of the set; a merged one when
 * it carries a label of the set, and only its follow-up's end moves it
 * (`followed-up`). A merged pull request whose follow-up failed, so that a
 * person acts, carries `followup-failed` whether it carries a label of the
 * set or not, until a follow-up is done. An open pull request a serialized
 * change area holds behind another (`contention.ts`) carries `held`
 * whatever its ledger says, and one whose place there cannot be told this
 * tick keeps the labels it has. A managed open pull request also gets the
 * readiness label (`readiness.ts`) granted, withdrawn or left as it is
 * from the facts read on its head; granting it takes `parked`, `stale` and
 * `driving` off, and on a pull request a person holds the tick adds no
 * state that promises the dispatcher will act. Every pull request read also gets its
 * marker labels (`pr-markers.ts`). Only a pull request whose labels
 * disagree is written, in one `gh` call for its state and one for its
 * markers; one that agrees costs nothing.
 *
 * Writes happen only with `--apply`, for a repository the machine file
 * lists; otherwise the receipt says what would be written. A write the
 * forge refuses (a label that does not exist, no permission) is a record of
 * the receipt, not a failed tick, and a later tick tries again: the failure
 * ledger (`failures.ts`) counts the failures in a row and backs the write
 * off, reported as waiting, until its next try. Just before a state write
 * the open pull request's ledger is re-read, and the write waits for a
 * later tick when the ledger changed since this tick read it, so a drive's
 * label for its newer ledger is not replaced from the older one
 * (`label-freshness.ts`). A write refused for a dispatch label the
 * repository does not have yet creates the label and writes again, and a
 * create the forge refuses is one need for the repository
 * (`label-create.ts`).
 */
import type { Contention } from "../contention.ts";
import type { ActionBook } from "../failures.ts";
import { editLabels } from "../forge.ts";
import { OWNER_EFFECT_MS, OWNER_WAIT } from "../owner-effects.ts";
import {
  carriesSet,
  hasCommand,
  type LabelChange,
  type LabelConfig,
  labelChange,
  type Projected,
  stateOf,
} from "../labels.ts";
import {
  type FollowupState,
  type MarkedLabels,
  markerChange,
} from "../pr-markers.ts";
import { failureText } from "../../../shared/failure-text.ts";
import {
  createsSettled,
  createWaits,
  type LabelCreate,
  labelCreator,
  missingOf,
} from "./label-create.ts";
import { liveDrive, type ReadyReading } from "../readiness.ts";
import type { LabelFacts } from "../../../shared/pr-labels/projection.ts";
import { blockedRearmWhy } from "../rearm-binding.ts";
import type {
  DrivenPr,
  Evidence,
  LabelCommand,
  LabelReport,
  LabelWrite,
  MergedPr,
} from "../types.ts";

export interface ProjectionInput {
  config: LabelConfig;
  /** The open pull requests, with their labels and what the markers read. */
  open: ReadonlyArray<{ number: number } & MarkedLabels>;
  /** The open pull requests read for a ledger this tick. */
  read: ReadonlySet<number>;
  drives: readonly DrivenPr[];
  merged: readonly MergedPr[];
  /** The merged pull requests whose follow-up is done. */
  followedUp: ReadonlySet<number>;
  /** The merged pull requests whose follow-up failed and waits for a person. */
  followupFailed: ReadonlySet<number>;
  /** The merged pull requests whose follow-up this tick cannot place (its markers do not read): their owed-steps marker is left as it is. */
  followupUnplaced: ReadonlySet<number>;
  /** The repository's manual-operations label; `null` when its name does not read, and the owed-steps marker is left as it is. */
  manualOps: string | null;
  /** The host's own authors, whose bot pull requests get no `automation` label (`automation.ts`). */
  own: readonly string[];
  /** The pull requests serialization holds, or cannot place, this tick. */
  serialized?: Pick<Contention, "held" | "unplaced">;
  /** Each managed open pull request's readiness this tick (`readiness.ts`); absent, the readiness label is left as it is. */
  readiness?: ReadonlyMap<number, ReadyReading>;
}

/** The ledger classes whose ledger reads: the `drive` command on them has been carried out. */
const READABLE = (d: DrivenPr | undefined): boolean =>
  d !== undefined && d.class !== "unarmed" && d.class !== "unplaced";

function driveNote(drive: DrivenPr | undefined): string {
  if (drive === undefined || drive.class === "unarmed")
    return "no drive ledger: a drive is armed once at this head, and the label is replaced by the state label once its ledger exists";
  if (drive.class === "unplaced")
    return `its drive ledger cannot be read this tick (${drive.why}), so the label is left as it is`;
  return `it has a drive ledger (${drive.class}): nothing is armed for the label, which is replaced by the state label`;
}

const HOLD_NOTE =
  "a person's hold: no stage runs on it while the label is there, and the tick never removes it";

/** The command labels one pull request carries, as the receipt reports them. */
function commandsOf(
  config: LabelConfig,
  number: number,
  labels: readonly string[],
  drive: DrivenPr | undefined,
  open: boolean,
): LabelCommand[] {
  const target = `PR #${number}`;
  const out: LabelCommand[] = [];
  if (hasCommand(config, labels, "drive"))
    out.push({
      target,
      command: "drive",
      note: open
        ? driveNote(drive)
        : "merged: the label does nothing here, and is left as it is",
    });
  if (hasCommand(config, labels, "rearm"))
    out.push({
      target,
      command: "rearm",
      note: rearmNote(drive?.evidence),
    });
  if (hasCommand(config, labels, "hold"))
    out.push({ target, command: "hold", note: HOLD_NOTE });
  return out;
}

/** The pull requests a person's `hold` label is on, open or merged; none where the labels are off. */
export function heldPullRequests(
  config: LabelConfig | null,
  prs: ReadonlyArray<{ number: number; labels?: string[] }>,
): Set<number> {
  if (config === null) return new Set();
  return new Set(
    prs
      .filter((p) => hasCommand(config, p.labels, "hold"))
      .map((p) => p.number),
  );
}

/** One tick's projection as it is planned: its input, the receipt's labels part and the changes so far. */
interface Planning {
  input: ProjectionInput;
  report: LabelReport;
  changes: LabelChange[];
}

/**
 * One pull request's changes: its state's where `projected` is given, and
 * its markers' in a call of their own, so a marker label the repository
 * lacks never holds a state back.
 */
function project(
  { input, report, changes }: Planning,
  pr: { number: number } & MarkedLabels,
  projected: Projected | null,
  consumeDrive: boolean,
  merged: FollowupState | null,
  facts: LabelFacts = {},
): void {
  const { number } = pr;
  if (projected !== null) {
    report.states.push({
      target: `PR #${number}`,
      state: projected === "unknown" ? "unknown" : projected.state,
    });
    const labels = pr.labels ?? [];
    const state = labelChange(
      input.config,
      number,
      labels,
      projected,
      consumeDrive,
      facts,
    );
    if (state !== null) changes.push(state);
  }
  const markers = markerChange(input, pr, merged);
  if (markers.add.length > 0 || markers.remove.length > 0)
    changes.push({ pr: number, ...markers, part: "markers" });
}

/** The open pull requests read: a managed one's state, and every one's markers. */
function projectOpen(planning: Planning): void {
  const { input } = planning;
  const drives = new Map(input.drives.map((d) => [d.number, d]));
  // Merged between the two listings: the merged state wins, as the plan has it.
  const mergedNumbers = new Set(input.merged.map((m) => m.number));
  for (const pr of input.open) {
    if (!input.read.has(pr.number) || mergedNumbers.has(pr.number)) continue;
    projectOpenPr(planning, pr, drives.get(pr.number));
  }
}

/** One open pull request read: its commands, its readiness verdict and its projection. */
function projectOpenPr(
  planning: Planning,
  pr: Planning["input"]["open"][number],
  drive: Planning["input"]["drives"][number] | undefined,
): void {
  const { input, report } = planning;
  const { config } = input;
  const labels = pr.labels ?? [];
  report.commands.push(...commandsOf(config, pr.number, labels, drive, true));
  const managed = drive !== undefined || carriesSet(config, labels);
  const state = managed ? serialState(input, pr.number, drive) : null;
  const ready = managed ? input.readiness?.get(pr.number) : undefined;
  if (ready !== undefined)
    report.ready = [
      ...(report.ready ?? []),
      { target: `PR #${pr.number}`, ...ready },
    ];
  project(planning, pr, state, READABLE(drive), null, {
    ...(ready === undefined ? {} : { ready: ready.verdict }),
    held: hasCommand(config, labels, "hold"),
    live: liveDrive(drive),
  });
}

/** The merged pull requests: a managed one's state, or a failed follow-up's whatever it carries, and every one's markers. */
function projectMerged(planning: Planning): void {
  const { input, report } = planning;
  for (const pr of input.merged) {
    const labels = pr.labels ?? [];
    const done = input.followedUp.has(pr.number);
    const failed = !done && input.followupFailed.has(pr.number);
    const managed = carriesSet(input.config, labels) || failed;
    if (managed)
      report.commands.push(
        ...commandsOf(input.config, pr.number, labels, undefined, false),
      );
    const state = managed ? mergedState(done, failed) : null;
    const followup: FollowupState = done
      ? "done"
      : input.followupUnplaced.has(pr.number)
        ? "unknown"
        : "not-done";
    // A merged pull request is no longer one a person merges: its readiness label goes with its state's write.
    project(planning, pr, state, false, followup, { ready: "not-ready" });
  }
}

/** The changes the projection wants, and the receipt's labels part before any write. */
export function planLabels(input: ProjectionInput): {
  report: LabelReport;
  changes: LabelChange[];
} {
  const { config } = input;
  const report: LabelReport = {
    prefix: config.prefix,
    onlyLabeled: config.onlyLabeled,
    unlabeled: input.open.filter((p) => !input.read.has(p.number)).length,
    states: [],
    commands: [],
    held: [],
    writes: [],
  };
  const planning: Planning = { input, report, changes: [] };
  projectOpen(planning);
  projectMerged(planning);
  return { report, changes: planning.changes };
}

/** A merged pull request's state: from its follow-up's end, and left as it is while it has none. */
function mergedState(done: boolean, failed: boolean): Projected {
  if (done) return { state: "followed-up" };
  return failed ? { state: "followup-failed" } : "unknown";
}

/** An open pull request's state: `held` while serialization holds it, its ledger's otherwise; left as it is while its place cannot be told. */
function serialState(
  input: ProjectionInput,
  pr: number,
  drive: DrivenPr | undefined,
): Projected {
  if (input.serialized?.unplaced.has(pr) === true) return "unknown";
  if (input.serialized?.held.has(pr) === true) return { state: "held" };
  return stateOf(drive);
}

/** How the projection may write this tick. */
export interface WriteMode {
  /** `--apply`, for a repository the machine file lists. */
  apply: boolean;
  ownerPermit?: import("../owner-effects.ts").OwnerPermit;
  /** Why the tick's time is spent; `null` while it is not. */
  late: () => string | null;
  /** The failure ledger: a write that keeps failing backs off, and each write's result is counted. */
  book?: ActionBook | null;
  /** Just before a write, why it is skipped this tick (its pull request's ledger changed since the tick read it, `label-freshness.ts`); `null` to write it. */
  current?: (change: LabelChange) => Promise<string | null>;
  /** The labels the tick creates when a write misses one (`label-create.ts`); none are created without it. */
  create?: LabelCreate;
}

/** The failure ledger's key of a pull request's label write; its markers' write keeps a key of its own. */
export const labelKey = (pr: number, part?: "markers"): string =>
  part === undefined ? `label PR #${pr}` : `label ${part} PR #${pr}`;

const describe = (c: LabelChange): string =>
  [...c.add.map((l) => `+${l}`), ...c.remove.map((l) => `-${l}`)].join(" ");

/** Why a write waits for a later tick: the tick's time is spent, the write backs off, or its ledger changed since the tick read it; `null` to write it now. */
async function waitsFor(
  change: LabelChange,
  key: string,
  mode: WriteMode,
): Promise<string | null> {
  const late = mode.late();
  if (late !== null) return late;
  const backing = mode.book?.waits(key) ?? createWaits(change.add, mode.book);
  if (backing !== null) return backing;
  const stale = (await mode.current?.(change)) ?? null;
  if (stale !== null) return stale;
  return mode.ownerPermit !== undefined && !(await mode.ownerPermit("labels"))
    ? OWNER_WAIT
    : null;
}

type Refusal = { why: string; missing: string[] } | null;

/**
 * Write once, then, while the forge names labels the repository lacks and the
 * tick may create them, create those and write again. A single edit can name
 * its missing labels one at a time, so retry no more often than the labels it
 * adds, keeping creation de-duplication and the tick's deadline and freshness
 * guard between remote calls. `early` is the outcome that ends the change.
 */
async function retryMissing(
  change: LabelChange,
  key: string,
  mode: WriteMode,
  creator: ReturnType<typeof labelCreator>,
  attempt: (change: LabelChange) => Promise<Refusal>,
): Promise<{
  refusal: Refusal;
  early: { outcome: "failed" | "waits"; detail: string } | null;
}> {
  let refusal = await attempt(change);
  for (
    let retries = 0;
    creator !== null && retries < change.add.length;
    retries++
  ) {
    const missing = refusal?.missing ?? [];
    if (missing.length === 0 || !missing.every(creator.knows)) break;
    const uncreated = await creator.ensure(missing);
    if (uncreated !== null) {
      const detail = `${describe(change)} was refused, and a later tick tries again: ${uncreated}`;
      return {
        refusal: null,
        early: {
          outcome: uncreated === OWNER_WAIT ? "waits" : "failed",
          detail,
        },
      };
    }
    const wait = await waitsFor(change, key, mode);
    if (wait !== null)
      return { refusal: null, early: { outcome: "waits", detail: wait } };
    refusal = await attempt(change);
  }
  return { refusal, early: null };
}

/** Write each change in one call, in pull request order; each outcome goes into the receipt. */
export async function writeLabels(
  slug: string,
  changes: readonly LabelChange[],
  mode: WriteMode,
  edit = editLabels,
): Promise<LabelWrite[]> {
  const out: LabelWrite[] = [];
  const creator = labelCreator(slug, mode.create, mode.book);
  const attempt = async (change: LabelChange): Promise<Refusal> => {
    try {
      const edited =
        mode.ownerPermit === undefined
          ? await edit(slug, change.pr, change.add, change.remove)
          : await edit(
              slug,
              change.pr,
              change.add,
              change.remove,
              OWNER_EFFECT_MS / 1_000,
            );
      if (edited.ok) return null;
      return { why: edited.failure.reason, missing: missingOf(edited.failure) };
    } catch (error) {
      return { why: failureText(error), missing: [] };
    }
  };
  for (const change of [...changes].sort((a, b) => a.pr - b.pr)) {
    const base = {
      target: `PR #${change.pr}`,
      add: change.add,
      remove: change.remove,
    };
    if (!mode.apply) {
      out.push({ ...base, outcome: "would", detail: describe(change) });
      continue;
    }
    const key = labelKey(change.pr, change.part);
    const waits = await waitsFor(change, key, mode);
    if (waits !== null) {
      out.push({ ...base, outcome: "waits", detail: waits });
      continue;
    }
    const of = { key, kind: "label" as const, target: base.target };
    const retried = await retryMissing(change, key, mode, creator, attempt);
    if (retried.early !== null) {
      out.push({ ...base, ...retried.early });
      continue;
    }
    const refusal = retried.refusal;
    if (refusal === null) {
      out.push({ ...base, outcome: "written", detail: describe(change) });
      mode.book?.ran(of, null);
      createsSettled(slug, change.add, mode.book);
      continue;
    }
    const why = refusal.why;
    out.push({
      ...base,
      outcome: "failed",
      detail: `${describe(change)} was refused, and a later tick tries again: ${why}`,
    });
    mode.book?.ran(of, `${describe(change)} was refused: ${why}`);
  }
  return out;
}

/** What a person's rearm label stands for now: a wait, an expiry, or a request for the drive's stop. */
function rearmNote(evidence: Evidence | undefined): string {
  if (typeof evidence?.rearmBlocked === "string")
    return blockedRearmWhy(evidence.rearmBlocked);
  return typeof evidence?.rearmExpired === "string"
    ? evidence.rearmExpired
    : "a request for this drive stop, consumed on launch or retired when it expires";
}
