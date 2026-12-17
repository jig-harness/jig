/**
 * What each procedure makes of a change by what it edits and what is recorded
 * of it, before anything is run on it. It is asked of every change of the
 * range, so that a change is left out for a reason the study can show, and
 * never because of a result.
 */
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import { matchesGlob } from "../../../plugin/shared/glob.ts";
import { failed, ok, type Outcome } from "../../../plugin/shared/outcome.ts";
import { resolveAreas } from "../../../scripts/change-areas.ts";
import type { CaseInput } from "../contract.ts";
import { type History, openHistory } from "../history.ts";
import { readCatalog } from "../pilot/routing.ts";
import {
  coveredSettings,
  NOT_COVERED,
  SETTING_MAP,
} from "../pilot/settings-map.ts";
import { workflowScopeReader } from "../pilot/workflow-reader.ts";
import type { Change, Source } from "./commits.ts";
import type { Eligibility } from "./select.ts";

/** What selects a procedure's changes. */
export interface Subject {
  instance: string;
  /** The globs a changed name must match one of. */
  paths: readonly string[];
  /** The evidence readers it requires, by name. */
  context: readonly string[];
}

/** One change as every procedure sees it. */
export interface ExaminedChange extends Change {
  /** Every changed name, both of a rename; `null` when they could not be read. */
  names: string[] | null;
  /** What each procedure makes of it, by instance. */
  of: ReadonlyMap<string, Eligibility>;
}

/** The scope of a case that covers no setting anybody could name. */
const SETTINGS = "machine settings";
/** A change is routed as a whole, so a CI case is about the repository. */
const ROUTING = "repository";

const overSettings = ({ context }: Subject): boolean =>
  context.includes("setting_behavior");
const overRuns = ({ context }: Subject): boolean =>
  context.includes("workflow_scope");

/** What is known of a change before it is looked at: nothing that leaves it out. */
const plain = (subject: Subject): Eligibility => ({
  state: "eligible",
  scope: overSettings(subject) ? SETTINGS : ROUTING,
  basis: overRuns(subject) ? "simulated" : "not-applicable",
  reason: null,
});

/** The files whose edit can put a setting in scope. */
const SETTING_FILES: ReadonlySet<string> = new Set(
  SETTING_MAP.flatMap(({ reference, readers }) => [reference.file, ...readers]),
);

/** A change for a procedure over machine settings: the settings it covers are the case's scope. */
async function settingsIn(
  history: History,
  names: readonly string[],
  known: Eligibility,
): Promise<Eligibility> {
  const none: Eligibility = {
    ...known,
    state: "excluded",
    reason: NOT_COVERED,
  };
  // Nothing but these files holds an entry or a reader, so there is nothing to read.
  if (!names.some((name) => SETTING_FILES.has(name))) return none;
  const covered = await coveredSettings(history, SETTING_MAP);
  if (!covered.ok)
    return { ...known, state: "unknown", reason: covered.failure.reason };
  const scope = covered.value.map(({ name }) => name).join(", ");
  return scope === "" ? none : { ...known, scope };
}

/** What the workflow reader's facts say of the run that is recorded for a change. */
interface Recorded {
  execution?: {
    state?: string;
    held?: boolean;
    mirrored?: boolean;
    /** What the record does not say. */
    unknown?: string[];
  };
}

/**
 * A change for a procedure over CI. A record that is its own run's can leave it
 * out. It stands for that run only when the record also says whether somebody
 * asked for every test; until then the change is a simulation of selection.
 */
async function runOf(
  history: History,
  source: Source,
  archive: unknown,
  known: Eligibility,
): Promise<Eligibility> {
  const asked = { repository: source.repository } as CaseInput;
  const read = await workflowScopeReader({ archive }).read(history, asked);
  if (read.coverage === "unavailable")
    return { ...known, state: "unknown", reason: read.gap };
  const { execution = {} } = read.facts as Recorded;
  const { state, held, mirrored, unknown = [] } = execution;
  if (state !== "recorded") return known;
  const verified: Eligibility = {
    ...known,
    basis: unknown.includes("deliberately-full")
      ? "simulated"
      : "event-verified",
  };
  if (held)
    return {
      ...verified,
      state: "excluded",
      reason: "its run was held back by a label",
    };
  return mirrored
    ? {
        ...verified,
        state: "excluded",
        reason: "its run repeated another run's result",
      }
    : verified;
}

async function eligibilityOf(
  history: History,
  source: Source,
  names: readonly string[],
  subject: Subject,
  archive: unknown,
): Promise<Eligibility> {
  const known = plain(subject);
  if (!names.some((name) => subject.paths.some((at) => matchesGlob(name, at))))
    return {
      ...known,
      state: "excluded",
      reason: "no changed path is one the procedure selects",
    };
  if (overSettings(subject)) return settingsIn(history, names, known);
  return overRuns(subject) ? runOf(history, source, archive, known) : known;
}

/** A change of which nothing could be read. What it is stays open, so it is no exclusion. */
const unread = (
  change: Change,
  subjects: readonly Subject[],
  reason: string,
): ExaminedChange => ({
  ...change,
  names: null,
  of: new Map(
    subjects.map((subject) => [
      subject.instance,
      { ...plain(subject), state: "unknown", reason },
    ]),
  ),
});

async function examineOne(
  source: Source,
  { head, base, at }: Change,
  subjects: readonly Subject[],
  archive: unknown,
): Promise<ExaminedChange> {
  const change = { head, base, at };
  const opened = await openHistory({ ...source, base, head });
  if (!opened.ok) return unread(change, subjects, opened.failure.reason);
  const history = opened.value;
  try {
    const changes = await history.changedPaths();
    if (!changes.ok) return unread(change, subjects, changes.failure.reason);
    const names = changes.value.flatMap(({ path, from }) =>
      from === undefined ? [path] : [from, path],
    );
    const of = new Map<string, Eligibility>();
    for (const subject of subjects)
      of.set(
        subject.instance,
        await eligibilityOf(history, source, names, subject, archive),
      );
    return { ...change, names, of };
  } finally {
    history.close();
  }
}

/** Each comparison has a repository of its own, so a few can be read at once. */
const AT_ONCE = 8;

/** What every one of `subjects` makes of each of `changes`, in their order. */
export async function examineChanges(
  source: Source,
  changes: readonly Change[],
  subjects: readonly Subject[],
  archive: unknown,
): Promise<ExaminedChange[]> {
  const examined: ExaminedChange[] = [];
  for (let from = 0; from < changes.length; from += AT_ONCE)
    examined.push(
      ...(await Promise.all(
        changes
          .slice(from, from + AT_ONCE)
          .map((change) => examineOne(source, change, subjects, archive)),
      )),
    );
  return examined;
}

/**
 * The change areas of each of `examined` under the catalog that `end` left,
 * as one text for each set. A change whose names are not known gets a text of
 * its own, so it equals no other.
 */
export async function areasAt(
  source: Source,
  { base, head }: Change,
  examined: readonly ExaminedChange[],
): Promise<Outcome<(head: string) => string, "selection">> {
  const opened = await openHistory({ ...source, base, head });
  if (!opened.ok) return failed("selection", opened.failure.reason);
  try {
    const catalog = await readCatalog(opened.value);
    if (!catalog.ok)
      return failed(
        "selection",
        `no incident can be matched to a clean change: ${catalog.failure.reason}`,
      );
    const { areas } = catalog.value;
    const sets = new Map(
      examined.map(({ head: at, names }) => [
        at,
        names === null
          ? `unread ${at}`
          : JSON.stringify(
              [...resolveAreas(names, areas).areas].sort(byCodeUnit),
            ),
      ]),
    );
    return ok((at) => sets.get(at) ?? `unread ${at}`);
  } finally {
    opened.value.close();
  }
}
