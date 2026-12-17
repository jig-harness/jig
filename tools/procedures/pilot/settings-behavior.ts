/**
 * The `setting_behavior` reader: what the code at the head of a change does
 * when a mapped setting is left out, supplied with fixed values and supplied
 * with the default its reference entry states at that same head.
 *
 * Code of the past runs only in the confined runner. The modules it needs are
 * read from the two commits' history and staged under their own paths, beside
 * a trusted program of this host that asks them and prints what came of it
 * (settings-probe.ts). Settings that need the same modules share one run, and
 * one whose code cannot run takes nothing from the rest: the facts then hold
 * the others, and the gap names it and says why.
 *
 * What was observed is what that code reported of itself. Code written to
 * deceive can report anything, and no confinement shows that it did.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  attempt,
  Defect,
  JigError,
  ok,
  type Outcome,
} from "../../../plugin/shared/outcome.ts";
import { canonicalJson, sha256 } from "../canonical.ts";
import type { CheckRunner, RunnerCode, StagedFile } from "../contract.ts";
import type { History } from "../history.ts";
import type { EvidenceReader, ReaderResult } from "../readers.ts";
import { type Modules, modulesFor } from "./settings-closure.ts";
import { readEntry } from "./settings-entry.ts";
import {
  coveredSettings,
  type MappedSetting,
  NOT_COVERED,
  SETTING_MAP,
  textAt,
} from "./settings-map.ts";
import {
  type Observed,
  readAnswer,
  runsFor,
  sectionsOf,
  withWritten,
  type Work,
} from "./settings-observed.ts";
import type { ProbedSetting, ProbeRequest } from "./settings-probe.ts";

const PROBE = join(import.meta.dir, "settings-probe.ts");
/** How long the probe may take for one group of settings. It loads the past code anew for every value, on one processor, beside whatever else the host does. */
const PROBE_MS = 60_000;

/**
 * The failures that say nothing of the case: this host could not confine the
 * run, was told to stop, or found a file other than it had written. The same
 * case would be observed at another time, so they may not be recorded as a
 * gap of it. A `Defect` is the one thing the snapshot throws on, and then
 * there is no snapshot at all.
 */
const HOST_FAILURES: ReadonlySet<RunnerCode> = new Set([
  "not-confined",
  "cancelled",
  "digest-mismatch",
]);

const staged = (path: string, bytes: Uint8Array): StagedFile => ({
  path,
  bytes,
  sha256: sha256(bytes),
});

/** A program file of this host's own. */
function trusted(path: string, at: string): StagedFile {
  const read = attempt("unreadable", "a probe program", () => readFileSync(at));
  if (!read.ok)
    throw new Defect(read.failure.reason, { cause: read.failure.cause });
  return staged(path, read.value);
}

/** Where each adapter the settings need is staged. */
function adaptersOf(works: readonly Work[]): Map<string, string> {
  const files = works.flatMap(({ setting }) => setting.consumer?.adapter ?? []);
  return new Map(
    [...new Set(files)].map((file, at) => [file, `probe/adapter-${at}.ts`]),
  );
}

/** What the probe is asked about one setting. */
function asProbed(
  work: Work,
  adapters: ReadonlyMap<string, string>,
): ProbedSetting {
  const { name, read, consumer } = work.setting;
  return {
    name,
    read,
    sections: sectionsOf(work),
    consumer:
      consumer === null
        ? null
        : { ...consumer, adapter: adapters.get(consumer.adapter) ?? "" },
  };
}

/** The raw standard error the runner hands over as the cause of a failed run; empty when there is none. */
const diagnosticsIn = (cause: unknown): string =>
  cause instanceof JigError && cause.code === "check-diagnostics"
    ? cause.message
    : "";

/** Why the collection stopped before another probe. */
const stopped = (): Defect =>
  new Defect("no setting could be observed: the check was cancelled", {
    cause: { code: "cancelled", reason: "the check was cancelled" },
  });

/** Run the code of `works`, which all need `modules`. */
async function observe(
  runner: CheckRunner,
  works: readonly Work[],
  modules: Modules,
  signal?: AbortSignal,
): Promise<Observed[]> {
  if (signal?.aborted) throw stopped();
  const adapters = adaptersOf(works);
  const request: ProbeRequest = {
    settings: works.map((work) => asProbed(work, adapters)),
  };
  const ran = await runner.run({
    program: [
      trusted("probe/main.ts", PROBE),
      ...[...adapters].map(([file, path]) => trusted(path, file)),
      ...[...modules].map(([path, bytes]) => staged(`repo/${path}`, bytes)),
    ],
    inputs: [],
    request: canonicalJson(request),
    timeoutMs: PROBE_MS,
    ...(signal === undefined ? {} : { signal }),
  });
  if (ran.ok) return readAnswer(ran.value, works);
  const { code, reason, cause } = ran.failure;
  if (HOST_FAILURES.has(code))
    throw new Defect(`no setting could be observed: ${reason}`, {
      cause: ran.failure,
    });
  const problem = withWritten(reason, diagnosticsIn(cause));
  return works.map(() => ({ problem }));
}

/** The modules a setting's functions are in. */
const entriesOf = ({ setting }: Work): string[] =>
  [setting.read.file, setting.consumer?.file ?? []].flat();

/** What is observed of each of `works`, those that need the same modules in one run. */
async function observeAll(
  runner: CheckRunner,
  history: History,
  works: readonly Work[],
  signal?: AbortSignal,
): Promise<Map<string, Observed>> {
  const groups = Map.groupBy(works, (work) => entriesOf(work).join("\n"));
  const all = new Map<string, Observed>();
  for (const group of groups.values()) {
    if (signal?.aborted) throw stopped();
    const entries = group.flatMap(entriesOf);
    const modules = await modulesFor(history, entries);
    if (signal?.aborted) throw stopped();
    const observed = modules.ok
      ? await observe(runner, group, modules.value, signal)
      : group.map((): Observed => ({ problem: modules.failure.reason }));
    for (const [at, { setting }] of group.entries())
      all.set(setting.name, observed[at] as Observed);
  }
  return all;
}

/** The runs of each setting, with the default its entry states at the head. */
async function workFor(
  history: History,
  settings: readonly MappedSetting[],
): Promise<Outcome<Work[], "unreadable">> {
  const works: Work[] = [];
  for (const setting of settings) {
    const { file, entry } = setting.reference;
    const text = await textAt(history, "head", file);
    if (!text.ok) return text;
    const stated = readEntry(text.value ?? "", entry);
    works.push(runsFor(setting, stated.default));
  }
  return ok(works);
}

/** Each problem once, after the settings that have it. */
function gapOf(problems: ReadonlyMap<string, string>): string {
  const same = Map.groupBy(problems, ([, problem]) => problem);
  return [...same]
    .map(
      ([problem, of]) => `${of.map(([name]) => name).join(", ")}: ${problem}`,
    )
    .join("; ");
}

/** The facts of the settings that were observed, and the gap the others leave. */
function resultOf(observed: ReadonlyMap<string, Observed>): ReaderResult {
  const settings: object[] = [];
  const problems = new Map<string, string>();
  for (const [name, one] of observed)
    if ("facts" in one) settings.push(one.facts);
    else problems.set(name, one.problem);
  if (problems.size === 0) return { coverage: "complete", facts: { settings } };
  const gap = gapOf(problems);
  return settings.length === 0
    ? { coverage: "unavailable", gap }
    : { coverage: "partial", facts: { settings }, gap };
}

/** The reader that observes the settings of `map` that `inScope` picks, the covered ones unless it says otherwise, through `runner`. */
export function settingBehaviorReader(
  runner: CheckRunner,
  map: readonly MappedSetting[] = SETTING_MAP,
  inScope: typeof coveredSettings = coveredSettings,
): EvidenceReader {
  return {
    name: "setting_behavior",
    version: "1",
    async read(history, _input, signal) {
      const covered = await inScope(history, map);
      if (!covered.ok)
        return { coverage: "unavailable", gap: covered.failure.reason };
      if (covered.value.length === 0)
        return { coverage: "unavailable", gap: NOT_COVERED };
      const works = await workFor(history, covered.value);
      return works.ok
        ? resultOf(await observeAll(runner, history, works.value, signal))
        : { coverage: "unavailable", gap: works.failure.reason };
    },
  };
}
