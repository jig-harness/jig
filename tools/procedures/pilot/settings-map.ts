/**
 * The machine settings the documentation procedure probes. For each the host
 * says where its reference entry is, which function reads it, what to supply
 * and which consumer shows what it controls. The map is trusted and belongs to
 * the host: no case adds a setting to it or changes how one is probed.
 *
 * A case covers the mapped settings whose entry or reader its change edits
 * ([pilot protocol](../../../docs/procedure-pilot.md)). Both readers of this
 * procedure ask `coveredSettings`, so they speak of the same ones, and a study
 * can ask it which changes to leave out.
 */
import { join } from "node:path";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import type { History } from "../history.ts";
import { readEntry } from "./settings-entry.ts";

/** An export of a module of the repository under examination. */
export interface ModuleExport {
  /** The module's repository path. */
  file: string;
  name: string;
}

/** What shows the effect of a setting, beside what its reader passes on. */
export interface ConsumerProbe extends ModuleExport {
  /** A trusted program file of this host, whose `observe` calls the consumer and says what it did. */
  adapter: string;
}

export interface MappedSetting {
  /** What a finding's scope calls it, such as `steward.every`. */
  name: string;
  /** The reference, and the name its table gives the setting. */
  reference: { file: string; entry: string };
  /** The files whose change puts the setting in scope beside its entry's. */
  readers: readonly string[];
  /** The function that reads the setting's section of the machine file. */
  read: ModuleExport;
  /** The setting's key in that section. */
  key: string;
  /** What else the section holds in every run. */
  beside: Readonly<Record<string, unknown>>;
  /** Different values, so that at most one of them is the default. */
  supplied: readonly [unknown, unknown, ...unknown[]];
  /** `null` while nothing shows what the setting controls. */
  consumer: ConsumerProbe | null;
}

const REFERENCE = "plugin/CONFIGURATION.md";
const REVIEW_CONFIG = "plugin/dispatch/lib/progress-review-config.ts";
const STEWARD_CONFIG = "plugin/dispatch/lib/steward-config.ts";

const REVIEW = {
  readers: [REVIEW_CONFIG],
  read: { file: REVIEW_CONFIG, name: "progressReviewSettings" },
  consumer: {
    file: "plugin/dispatch/lib/progress-review-tick.ts",
    name: "reviewPrepared",
    adapter: join(import.meta.dir, "settings-probe-review.ts"),
  },
} as const;

const STEWARD = {
  readers: [STEWARD_CONFIG],
  read: { file: STEWARD_CONFIG, name: "stewardSettings" },
} as const;

const STEWARD_STAGE = {
  file: "plugin/dispatch/lib/steward-apply.ts",
  name: "applyStewardRecords",
  adapter: join(import.meta.dir, "settings-probe-steward.ts"),
} as const;

const ON_OR_OFF = { key: "enabled", supplied: [true, false] } as const;
const INTERVAL = { key: "every", supplied: ["90m", "7h"] } as const;

const named = (name: string) => ({
  name,
  reference: { file: REFERENCE, entry: name },
});

/** The settings of the pilot's study. */
export const SETTING_MAP: readonly MappedSetting[] = [
  {
    ...named("progress_review.enabled"),
    ...REVIEW,
    ...ON_OR_OFF,
    beside: {},
  },
  {
    ...named("progress_review.every"),
    ...REVIEW,
    ...INTERVAL,
    // While the review is off nothing runs, whatever its interval.
    beside: { enabled: true },
  },
  {
    ...named("steward.enabled"),
    ...STEWARD,
    ...ON_OR_OFF,
    beside: {},
    consumer: STEWARD_STAGE,
  },
  {
    ...named("steward.every"),
    ...STEWARD,
    ...INTERVAL,
    beside: {},
    // The reader is where it ends, so there is no consumer to ask.
    consumer: null,
  },
];

/** The most bytes of a reference, or of one module that reads a setting. */
const MOST_BYTES = 4 * 1024 * 1024;

/** The whole text of `path` at one revision; `null` when it is not there. */
export async function textAt(
  history: History,
  revision: "base" | "head",
  path: string,
): Promise<Outcome<string | null, "unreadable">> {
  const read = await history.readFile(revision, path, MOST_BYTES);
  if (!read.ok && read.failure.code === "not-found") return ok(null);
  if (!read.ok) return failed("unreadable", read.failure.reason);
  if (read.value.truncated)
    return failed("unreadable", `${path} is too long at the ${revision}`);
  const { bytes } = read.value;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const text = attempt("unreadable", "", () => decoder.decode(bytes));
  return text.ok
    ? text
    : failed("unreadable", `${path} is not UTF-8 at the ${revision}`);
}

/** The text of a file at one revision, each read once. */
type Texts = (
  revision: "base" | "head",
  path: string,
) => ReturnType<typeof textAt>;

function readOnce(history: History): Texts {
  const texts = new Map<string, ReturnType<typeof textAt>>();
  return (revision, path) => {
    const key = `${revision} ${path}`;
    const text = texts.get(key) ?? textAt(history, revision, path);
    texts.set(key, text);
    return text;
  };
}

/** Whether what `part` takes from `path` differs between the two revisions. A file that is not there has no part. */
async function edited(
  texts: Texts,
  path: string,
  part: (text: string) => string | null,
): Promise<Outcome<boolean, "unreadable">> {
  const base = await texts("base", path);
  if (!base.ok) return base;
  const head = await texts("head", path);
  if (!head.ok) return head;
  const [before, after] = [base.value, head.value].map((text) =>
    text === null ? null : part(text),
  );
  return ok(before !== after);
}

/** Whether the change edits the setting's entry or one of its readers. */
async function isCovered(
  texts: Texts,
  { reference, readers }: MappedSetting,
): Promise<Outcome<boolean, "unreadable">> {
  const entry = (text: string) => readEntry(text, reference.entry).text;
  const own = await edited(texts, reference.file, entry);
  if (!own.ok || own.value) return own;
  for (const path of readers) {
    const reader = await edited(texts, path, (text) => text);
    if (!reader.ok || reader.value) return reader;
  }
  return ok(false);
}

/**
 * The settings of `map` whose reference entry or reader differs between the
 * two revisions, in the map's order. An empty list means that the change is
 * no case of this procedure. A file that cannot be read leaves that unknown.
 */
export async function coveredSettings(
  history: History,
  map: readonly MappedSetting[],
): Promise<Outcome<MappedSetting[], "unreadable">> {
  const texts = readOnce(history);
  const covered: MappedSetting[] = [];
  for (const setting of map) {
    const found = await isCovered(texts, setting);
    if (!found.ok) return found;
    if (found.value) covered.push(setting);
  }
  return ok(covered);
}

/** The gap of a reader when the change covers no setting: such a case is not eligible, which is not the same as a clean one. */
export const NOT_COVERED =
  "the change edits no mapped setting's entry or reader, so this is no case of the procedure";
