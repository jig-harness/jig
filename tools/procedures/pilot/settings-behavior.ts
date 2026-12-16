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
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { attempt, Defect } from "../../../plugin/shared/outcome.ts";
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
  type Work,
} from "./settings-observed.ts";
import type { ProbedSetting, ProbeRequest } from "./settings-probe.ts";

const PROBE = join(import.meta.dir, "settings-probe.ts");
/** How long one run may take; the largest takes about a second. */
const RUN_MS = 60_000;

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
  if (!read.ok) throw new Defect(read.failure.reason);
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
  { setting, asked }: Work,
  adapters: ReadonlyMap<string, string>,
): ProbedSetting {
  const { name, read, consumer } = setting;
  return {
    name,
    read,
    sections: asked.map(({ section }) => section),
    consumer:
      consumer === null
        ? null
        : { ...consumer, adapter: adapters.get(consumer.adapter) ?? "" },
  };
}

/** Run the code of `works`, which all need `modules`. */
async function observe(
  runner: CheckRunner,
  works: readonly Work[],
  modules: Modules,
): Promise<Observed[]> {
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
    timeoutMs: RUN_MS,
  });
  if (ran.ok) return readAnswer(ran.value.stdout, works);
  const { code, reason } = ran.failure;
  if (HOST_FAILURES.has(code))
    throw new Defect(`no setting could be observed: ${reason}`);
  return works.map(() => ({ problem: reason }));
}

/** The modules a setting's functions are in. */
const entriesOf = ({ setting }: Work): string[] =>
  [setting.read.file, setting.consumer?.file ?? []].flat();

/** What is observed of each of `works`, those that need the same modules in one run. */
async function observeAll(
  runner: CheckRunner,
  history: History,
  works: readonly Work[],
): Promise<Map<string, Observed>> {
  const groups = Map.groupBy(works, (work) => entriesOf(work).join("\n"));
  const all = new Map<string, Observed>();
  for (const group of groups.values()) {
    const entries = group.flatMap(entriesOf);
    const modules = await modulesFor(history, entries);
    const observed = modules.ok
      ? await observe(runner, group, modules.value)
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
): Promise<Work[]> {
  const works: Work[] = [];
  for (const setting of settings) {
    const { file, entry } = setting.reference;
    const text = await textAt(history, "head", file);
    const stated = readEntry((text.ok ? text.value : null) ?? "", entry);
    works.push(runsFor(setting, stated.default));
  }
  return works;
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

/** The reader that observes the covered settings of `map` through `runner`. */
export function settingBehaviorReader(
  runner: CheckRunner,
  map: readonly MappedSetting[] = SETTING_MAP,
): EvidenceReader {
  return {
    name: "setting_behavior",
    version: "1",
    async read(history) {
      const covered = await coveredSettings(history, map);
      if (!covered.ok)
        return { coverage: "unavailable", gap: covered.failure.reason };
      if (covered.value.length === 0)
        return { coverage: "unavailable", gap: NOT_COVERED };
      const works = await workFor(history, covered.value);
      return resultOf(await observeAll(runner, history, works));
    },
  };
}
