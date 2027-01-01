// Scope: the shape of the one kept row of a change, a pull request that Jig opened
// or took over and that was merged. It lies in the partition of the pull's
// repository. Its runs are entries of their own, because each of them goes with
// its run, and whoever reads the row sums them. Its only date is the day on which
// the change ended. How long before that a run began is a duration.
import { canonicalJson, parseStoredJson } from "../records.ts";
import { type Fields, fields, whole } from "./model.ts";
import { keptRowIn, type StoredRow } from "./kept-names.ts";

/** Its binding lists the repositories that the work of the change rests on. */
export const CHANGE_RECORD = "change-record";

/** What a run was for. A run whose purpose nobody knows says none. */
export type Purpose =
  | "first-version"
  | "review"
  | "checks"
  | "review-and-checks"
  | "conflict"
  | "follow-up";

/** One attempt of the change. What nobody stated is left out. */
export interface ChangeRun {
  readonly workId: string;
  readonly attempt: number;
  /** The day on which its last report ended, or on which it began without one. */
  readonly dayMs: number;
  /** How long before the end of the change it began. A follow-up began later,
   * and has a number below zero. */
  readonly beforeEndMs?: number;
  readonly ranMs?: number;
  readonly purpose?: Purpose;
  /** The program, the model and the effort that were chosen for it. */
  readonly tool?: string;
  readonly model?: string;
  readonly tier?: string;
  readonly effort?: string;
  readonly metered?: true;
  /** What its reports said, as its own row has them, without a time. */
  readonly reports?: readonly Fields[];
  /** Not all of its reports are there. */
  readonly isLess?: true;
  /** What was in force at the first start of this work, and the day of it. */
  readonly start?: Fields;
  readonly startDayMs?: number;
}

/** One version of the change as a read compared it with its base. */
export interface ChangeVersion {
  readonly head: string;
  readonly base: string;
  /** Both are left out when no read of it could count them. */
  readonly additions?: number;
  readonly deletions?: number;
}

/** The areas that the last comparison touched, by the repository's catalogue at
 * this commit, or why they are not known. */
export type ChangeAreas =
  | {
      readonly revision: string;
      readonly names: readonly string[];
      /** There were more than a row takes. */
      readonly more?: true;
      /** A later version was never compared. */
      readonly isEarlier?: true;
    }
  | { readonly gap: string };

/** The versions in the order in which reads first saw them, each once. */
export interface ChangeSizes {
  readonly versions: readonly ChangeVersion[];
  /** The place of the one that ended, when that is not the last one. */
  readonly last?: number;
  /** The number of the last read that was gone through. */
  readonly lastRead?: number;
  /** Versions between the last two are left out. */
  readonly moreVersions?: true;
  readonly areas?: ChangeAreas;
}

export interface ChangeRecord extends ChangeSizes {
  readonly version: 1;
  readonly end: "merged";
  /** The day on which the Hub learned of the end, when that is another one. */
  readonly learnedDayMs?: number;
  /** A person began it, and Jig took it over. */
  readonly takenOver?: true;
  readonly runs: readonly ChangeRun[];
  /** There were more runs than a row takes. */
  readonly moreRuns?: true;
  /** An attempt that opened it counts for another change. */
  readonly sharedRuns?: true;
  /** Something of it had its time or was purged, so its figures are "at least". */
  readonly isPartial?: true;
  /** An earlier row could not be read. */
  readonly lost?: true;
  /** The repositories, when they are too many for the binding. */
  readonly repositories?: readonly string[];
}

const isRun = (value: unknown) => {
  const run = fields(value);
  return (
    typeof run?.workId === "string" &&
    whole(run.attempt) !== null &&
    whole(run.dayMs) !== null &&
    (run.startDayMs === undefined || whole(run.startDayMs) !== null) &&
    (run.start === undefined || fields(run.start) !== undefined) &&
    (run.reports === undefined || Array.isArray(run.reports))
  );
};
const isVersion = (value: unknown) => {
  const version = fields(value);
  return typeof version?.head === "string" && typeof version.base === "string";
};

/** The kept row and the repositories it names, or undefined when it can't be
 * read. */
export const changeRecordIn = (row: StoredRow) =>
  keptRowIn<ChangeRecord>(
    row,
    ({ runs, versions }) =>
      Array.isArray(runs) &&
      runs.every(isRun) &&
      Array.isArray(versions) &&
      versions.every(isVersion),
  );

/** The row without the runs that `isOver` names, and with what `shorter` leaves of
 * the others. Undefined when that changes nothing, or when nobody can read it. */
export function withoutRuns(
  body: string,
  isOver: (run: ChangeRun) => boolean,
  shorter: (run: ChangeRun) => ChangeRun = (run) => run,
): string | undefined {
  if (!changeRecordIn({ binding: "[]", body })) return undefined;
  const record = fields(parseStoredJson(body)) as unknown as ChangeRecord;
  const left = record.runs.filter((run) => !isOver(run));
  const text = canonicalJson({
    ...record,
    runs: left.map(shorter),
    ...(left.length < record.runs.length ? { isPartial: true } : {}),
  });
  return text === canonicalJson(record) ? undefined : text;
}

/** The day by which a purge ends the parent of a run's item, as it does in the
 * facts of its claim. A report can end much later. */
export const parentDayOf = ({ startDayMs, dayMs }: ChangeRun): number =>
  startDayMs ?? dayMs;

/** The run of an attempt that is not the first of its issue any more. */
export function withoutStart(run: ChangeRun): ChangeRun {
  const { start: _start, startDayMs: _day, ...rest } = run;
  return rest;
}

/** The run without the parent of its item. */
export function withoutParent({ start, ...run }: ChangeRun): ChangeRun {
  const { parent: _parent, ...rest } = start ?? {};
  return { ...run, start: rest };
}
