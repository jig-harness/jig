#!/usr/bin/env bun
import { readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { cli, strictOptions } from "../../../../lib/cli.ts";
import { couldNotCheck, oneLine } from "../../../../lib/findings.ts";
import { byCodeUnit } from "../../../../plugin/shared/code-unit-order.ts";
import {
  type JunitCase,
  type JunitReport,
  JunitReportError,
  parseJunitReport,
} from "../../../../plugin/shared/junit-report.ts";

const RULE = "test-changes";
const USAGE =
  "usage: check-test-changes.ts --base report.xml --head report.xml [--full] [--base-root path] [--head-root path]\n" +
  "Repeat --base or --head for multiple reports from the same run.\n" +
  "A quiet report is not proof that all tests still run or check the same things.";

// Bun uses these failed cases for a runner failure outside a test.
const RUNNER_FAILURES = new Set([
  "(unhandled error)",
  "(worker crashed)",
  "(interrupted)",
  "(aborted)",
]);

export interface LocatedCase {
  name: string;
  file: string;
  suite: string[];
  classname: string;
  skipped: boolean;
  assertions: number | undefined;
}

export interface Run {
  files: Set<string>;
  cases: LocatedCase[];
}

function isAbsolute(path: string): boolean {
  return posix.isAbsolute(path) || /^[A-Za-z]:\//.test(path);
}

function repoFile(file: string, root: string): string {
  const path = posix.normalize(file.replaceAll("\\", "/"));
  if (!root) return path;
  if (path.startsWith(root)) return path.slice(root.length);
  if (isAbsolute(path))
    throw new JunitReportError(
      `file ${JSON.stringify(file)} is outside checkout root ${JSON.stringify(root)}`,
    );
  return path;
}

function suiteNames(ancestry: JunitReport["suites"], file: string): string[] {
  const [outer, ...inner] = ancestry;
  // A file wrapper adds no identity beyond the file; a named suite does.
  const wrapper =
    outer &&
    (outer.name === "(unnamed)" ||
      [file, outer.file].some(
        (path) => path && repoFile(path, "") === repoFile(outer.name, ""),
      ));
  return (wrapper ? inner : ancestry).map((suite) => suite.name);
}

function isRunnerFailure(test: JunitCase): boolean {
  // Bun's synthetic records have a file, an empty class, and zero time and assertions.
  return (
    test.failed &&
    Boolean(test.file) &&
    test.classname === "" &&
    test.time === 0 &&
    test.assertions === 0 &&
    RUNNER_FAILURES.has(test.name)
  );
}

function readCase(
  test: JunitCase,
  report: JunitReport,
  root: string,
): LocatedCase {
  const ancestry = test.suites
    .map((index) => report.suites[index])
    .filter((suite) => suite !== undefined);
  const file = [
    test.file,
    ...ancestry.toReversed().map((suite) => suite.file),
  ].find((path) => path?.trim());
  if (!test.name.trim()) throw new JunitReportError("a testcase has no name");
  if (isRunnerFailure(test))
    throw new JunitReportError(
      `incomplete inventory: runner failure record ${JSON.stringify(test.name)} in ${JSON.stringify(test.file)}`,
    );
  if (!file)
    throw new JunitReportError(
      `case ${JSON.stringify(test.name)} has no file attribute on its testcase or suites`,
    );
  if (test.assertions === null)
    throw new JunitReportError(
      `case ${JSON.stringify(test.name)} has an invalid assertions count`,
    );
  const normalizedFile = repoFile(file, root);
  const classPath = repoFile(test.classname, "");
  // A class label that echoes the source path adds no identity beyond the file.
  const classname = [normalizedFile, repoFile(file, "")].includes(classPath)
    ? ""
    : test.classname;
  return {
    name: test.name,
    file: normalizedFile,
    suite: suiteNames(ancestry, file),
    classname,
    skipped: test.skipped,
    assertions: test.assertions,
  };
}

function decodeReport(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new JunitReportError("invalid UTF-8", { cause: error });
  }
}

function readReport(text: string, root: string): Run {
  const junit = parseJunitReport(text, { validateCounts: true });
  if (junit.cases.length === 0)
    throw new JunitReportError("the report lists no test case");
  const cases = junit.cases.map((test) => readCase(test, junit, root));
  const files = new Set(cases.map((test) => test.file));
  for (const { file } of junit.suites)
    if (file?.trim()) files.add(repoFile(file, root));
  return { files, cases };
}

function readRun(
  side: string,
  paths: string[],
  checkout: string | undefined,
): Run {
  const root = checkout?.replaceAll("\\", "/") ?? "";
  const absolute =
    root && (isAbsolute(root) ? root : resolve(root).replaceAll("\\", "/"));
  const prefix = absolute && `${posix.normalize(absolute).replace(/\/$/, "")}/`;
  const sources = new Set<string>();
  const contents = new Set<string>();
  const reports = paths.map((path) => {
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (!stat?.isFile())
        throw new JunitReportError(
          "not a file: the runner did not write it or the path is wrong",
        );
      const source = `${stat.dev}:${stat.ino}`;
      const text = decodeReport(readFileSync(path));
      const document = text.trim();
      if (sources.has(source) || contents.has(document))
        throw new JunitReportError("repeats another report on this side");
      sources.add(source);
      contents.add(document);
      return readReport(text, prefix);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new JunitReportError(`${side} report ${path}: ${reason}`, {
        cause: error,
      });
    }
  });
  return {
    files: new Set(reports.flatMap(({ files }) => [...files])),
    cases: reports.flatMap(({ cases }) => cases),
  };
}

type CasePair = [LocatedCase, LocatedCase];

type Contenders = [LocatedCase[], LocatedCase[]];

const identity = (c: LocatedCase) => [c.file, c.suite, c.classname, c.name];
const observation = (c: LocatedCase) =>
  c.skipped ? "skipped" : (c.assertions ?? "ran");
const sameCopies = (cases: LocatedCase[]): boolean => {
  const key = (c: LocatedCase) => JSON.stringify([identity(c), observation(c)]);
  const [first, ...rest] = cases;
  if (!first) return false;
  const exemplar = key(first);
  return rest.every((c) => key(c) === exemplar);
};

function sameObservations(a: LocatedCase[], b: LocatedCase[]): boolean {
  if (a.length !== b.length) return false;
  const ordered = (cases: LocatedCase[]) =>
    cases.map((c) => String(observation(c))).sort(byCodeUnit);
  const left = ordered(a);
  return ordered(b).every((seen, i) => seen === left[i]);
}

const matchKeys = [
  (c: LocatedCase) => JSON.stringify(identity(c)),
  (c: LocatedCase) =>
    c.suite.length || c.classname
      ? JSON.stringify([c.suite, c.classname, c.name])
      : undefined,
  (c: LocatedCase) => JSON.stringify([c.file, c.name]),
  (c: LocatedCase) => c.name,
];

// An empty result accounts for an unchanged group. Undefined means that
// the group's possible assignments differ in what they match or leave over.
function pairGroup(
  old: LocatedCase[],
  next: LocatedCase[],
  exact: boolean,
): CasePair[] | undefined {
  if (exact && sameObservations(old, next)) return [];
  if (
    (old.length >= next.length && sameCopies(old)) ||
    (next.length >= old.length && sameCopies(next))
  ) {
    return old.flatMap<CasePair>((a, i) => {
      const b = next[i];
      return b ? [[a, b]] : [];
    });
  }
  return undefined;
}

function matchCases(base: Run, head: Run) {
  const before = new Set(base.cases);
  const after = new Set(head.cases);
  const pairs: CasePair[] = [];
  const undecided: Contenders[] = [];
  // Every tier reserves its matches and unresolved contenders before a
  // weaker tier can see what remains. Status and counts never choose a pair.
  for (const [rank, key] of matchKeys.entries()) {
    const candidates = Map.groupBy(after, key);
    candidates.delete(undefined);
    for (const [id, old] of Map.groupBy(before, key)) {
      const next = candidates.get(id);
      if (!next) continue;
      const matches = pairGroup(old, next, rank === 0);
      if (matches?.length) {
        matches.forEach(([a, b]) => {
          pairs.push([a, b]);
          before.delete(a);
          after.delete(b);
        });
        continue;
      }
      if (!matches) undecided.push([old, next]);
      old.forEach((c) => {
        before.delete(c);
      });
      next.forEach((c) => {
        after.delete(c);
      });
    }
  }
  return { before, after, pairs, undecided };
}

function cell(value: string): string {
  return oneLine(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[\\|`*_[\]]/g, "\\$&");
}

function title(test: LocatedCase): string {
  const labels = test.suite.filter(Boolean);
  if (test.classname && !labels.includes(test.classname))
    labels.push(test.classname);
  const context = labels.join(" › ");
  return context ? `${test.name} [${context}]` : test.name;
}

function reportedChange(
  before: LocatedCase,
  after: LocatedCase,
): string | undefined {
  if (after.skipped) return `Skipped · ${title(after)}`;
  if (
    before.assertions !== undefined &&
    after.assertions !== undefined &&
    after.assertions < before.assertions
  )
    return `Fewer assertions · ${title(after)} (${before.assertions} → ${after.assertions})`;
  return undefined;
}

interface ChangeRow {
  base: string;
  head: string;
}

function changedRows(pairs: CasePair[], covered: Set<string>) {
  return pairs.flatMap(([a, b]) => {
    if (a.skipped || (!covered.has(a.file) && !covered.has(b.file))) return [];
    const change = reportedChange(a, b);
    if (!change) return [];
    const file = covered.has(a.file) ? a.file : b.file;
    const origin = a.file === file ? "" : ` (from ${a.file})`;
    const destination = b.file === file ? "" : ` (in ${b.file})`;
    return [
      { file, base: `Ran · ${title(a)}${origin}`, head: change + destination },
    ];
  });
}

function describeContenders(cases: LocatedCase[]): string {
  const names = cases.map((c) => {
    const seen = observation(c);
    const result = typeof seen === "number" ? `${seen} assertions` : seen;
    return `${title(c)} (${c.file}, ${result})`;
  });
  return `Undecided · ${names.sort(byCodeUnit).join(" / ")}`;
}

function undecidedRows(groups: Contenders[], covered: Set<string>) {
  return groups.flatMap(([base, head]) => {
    const [file] = [...base, ...head]
      .map((c) => c.file)
      .filter((path) => covered.has(path))
      .sort(byCodeUnit);
    return file
      ? [
          {
            file,
            base: describeContenders(base),
            head: describeContenders(head),
          },
        ]
      : [];
  });
}

function showFile(
  path: string,
  gone: LocatedCase[],
  added: LocatedCase[],
  changed: ChangeRow[],
): string {
  const before = gone.map(title).sort(byCodeUnit);
  const after = added.map(title).sort(byCodeUnit);
  const rows = [`\n**${cell(path)}**\n\n| Base | Change |\n| --- | --- |`];
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const old = before[i];
    const current = after[i];
    rows.push(
      `| ${old === undefined ? "" : cell(`Gone · ${old}`)} | ${current === undefined ? "" : cell(`New · ${current}`)} |`,
    );
  }
  const rendered = changed.map(
    (row) => `| ${cell(row.base)} | ${cell(row.head)} |`,
  );
  return rows.concat(rendered.sort(byCodeUnit)).join("\n");
}

export function compareRuns(base: Run, head: Run, full: boolean): string {
  const covered = full
    ? base.files.union(head.files)
    : base.files.intersection(head.files);
  const scope = `Compared ${covered.size} ${full ? "selected" : "common"} file(s) (base ${base.files.size}, head ${head.files.size}).`;
  if (!covered.size) return `${scope}\nNo files are in scope for comparison.`;
  const { before, after, pairs, undecided } = matchCases(base, head);
  const gone = Map.groupBy(
    [...before].filter((test) => !test.skipped),
    (test) => test.file,
  );
  const added = Map.groupBy(after, (test) => test.file);
  const changed = Map.groupBy(
    changedRows(pairs, covered).concat(undecidedRows(undecided, covered)),
    (row) => row.file,
  );
  const affected = [...covered].filter(
    (path) => gone.has(path) || added.has(path) || changed.has(path),
  );
  if (!affected.length) return `${scope}\nNo test changes in scope.`;
  const tables = affected
    .sort(byCodeUnit)
    .map((path) =>
      showFile(
        path,
        gone.get(path) ?? [],
        added.get(path) ?? [],
        changed.get(path) ?? [],
      ),
    );
  return [scope, ...tables].join("\n");
}

function checkTestChanges(args: string[]): number {
  const { values } = strictOptions(
    {
      args,
      options: {
        base: { type: "string", multiple: true },
        head: { type: "string", multiple: true },
        full: { type: "boolean", default: false },
        "base-root": { type: "string" },
        "head-root": { type: "string" },
      },
    },
    USAGE,
  );
  if (!values.base?.length || !values.head?.length)
    return couldNotCheck(RULE, USAGE);

  try {
    const base = readRun("base", values.base, values["base-root"]);
    const head = readRun("head", values.head, values["head-root"]);
    console.log(compareRuns(base, head, values.full));
    return 0;
  } catch (error) {
    if (!(error instanceof JunitReportError)) throw error;
    return couldNotCheck(RULE, error.message);
  }
}

if (import.meta.main) cli(() => checkTestChanges(process.argv.slice(2)));
