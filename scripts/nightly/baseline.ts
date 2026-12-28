// The nightly run's known-failure baseline (`.config/nightly-baseline.yaml`):
// the tests known to fail on macOS or Windows, each under a group that says
// why and which issue owns the fix. scripts/test.ts reads it when the nightly
// workflow names it, so a failure it records does not fail the run and one it
// does not record does; scripts/check-nightly-baseline.ts keeps it valid.
//
// A test is named as bun names it: the file's path from the repository root,
// with forward slashes, and the test's full name, its `describe` blocks and
// its own title joined by ` > `. A hook that fails outside any test is
// `(unnamed)`, under the blocks it sits in. Every hook in a scope fails under
// that one name, so a recorded hook failure also names the text its failure
// message holds, and excuses only a hook failure whose message holds it.
import { load as loadYaml } from "../../plugin/shared/yaml.ts";
import { isRecord } from "../../lib/record.ts";

/** A nightly command that cannot go on: a usage error, or input it cannot read. */
export class NightlyError extends Error {}

/** Where the nightly runs, by the names the baseline uses. */
export const PLATFORMS = ["linux", "macos", "windows"] as const;
export type Platform = (typeof PLATFORMS)[number];

/** The baseline's name for a `process.platform`. */
export function platformName(platform: string = process.platform): Platform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/** One test, by its file and its full name. */
export interface TestId {
  file: string;
  name: string;
}

/** One recorded failure: the test, where it fails, why, and who fixes it. */
export interface BaselineEntry extends TestId {
  platform: Platform;
  reason: string;
  issue: string;
  /** For a hook's failure, `(unnamed)`: the text its failure message holds. */
  failure?: string;
}

/** A test's key: file and full name, which no title can split ambiguously. */
export const testKey = (test: TestId): string => `${test.file}\n${test.name}`;

/** The title bun gives a hook that fails outside any test. */
export const UNNAMED = "(unnamed)";

/** Whether the name is a hook's failure rather than a test's. */
export const isUnnamed = (name: string): boolean =>
  name === UNNAMED || name.endsWith(` > ${UNNAMED}`);

/** The fewest characters a hook failure's recorded text may hold: a shorter one would match most messages. */
export const MIN_FAILURE_TEXT = 8;

/**
 * Whether a recorded failure accounts for a failing case with this message:
 * a test's entry by its name alone, a hook's only when the message holds the
 * entry's failure text, so one recorded hook failure never excuses another
 * that fails in the same scope.
 */
export const accountsFor = (entry: BaselineEntry, message: string): boolean =>
  !isUnnamed(entry.name) ||
  (entry.failure !== undefined &&
    entry.failure.trim().length >= MIN_FAILURE_TEXT &&
    message.includes(entry.failure));

/**
 * A recorded failure text as a quoted, escaped literal that keeps every
 * character apart: a space beside another space is escaped too, since
 * Markdown and log views collapse a run of them. It is never shortened, so
 * two entries that differ only late in their text stay apart.
 */
export const failureLiteral = (text: string): string =>
  JSON.stringify(text).replace(/ (?= )|(?<= ) /g, "\\u0020");

/** A recorded failure text as one Markdown code span around its literal. */
export function failureCode(text: string): string {
  const literal = failureLiteral(text);
  const longest = Math.max(
    0,
    ...(literal.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(longest + 1);
  return `${fence}${literal}${fence}`;
}

const GROUP_KEYS = new Set(["platform", "issue", "reason", "tests"]);

/** A problem with the baseline's content, located by its group. */
export interface BaselineProblem {
  where: string;
  problem: string;
}

/** Each group field's rule, and what is said when a group breaks it. */
const GROUP_RULES: Array<
  [(group: Record<string, unknown>) => boolean, string]
> = [
  [
    (group) => PLATFORMS.some((p) => p === group.platform),
    `platform must be one of ${PLATFORMS.join(", ")}`,
  ],
  [
    (group) =>
      typeof group.issue === "string" && /^#[1-9][0-9]*$/.test(group.issue),
    'issue must be the owning issue as "#<number>"',
  ],
  [
    (group) => typeof group.reason === "string" && !!group.reason.trim(),
    "reason must say why the tests fail",
  ],
  [
    (group) => isRecord(group.tests) && !!Object.keys(group.tests).length,
    "tests must map each test file to the names that fail in it",
  ],
];

function groupProblems(group: unknown, where: string): BaselineProblem[] {
  if (!isRecord(group))
    return [{ where, problem: "a group must be a mapping" }];
  const unknown = Object.keys(group)
    .filter((key) => !GROUP_KEYS.has(key))
    .map((key) => `unknown field ${JSON.stringify(key)}`);
  const broken = GROUP_RULES.filter(([holds]) => !holds(group)).map(
    ([, problem]) => problem,
  );
  return [...unknown, ...broken].map((problem) => ({ where, problem }));
}

function fileProblems(
  file: string,
  names: unknown,
  where: string,
): BaselineProblem[] {
  const problems: BaselineProblem[] = [];
  const at = `${where}, ${file}`;
  if (
    file.startsWith("/") ||
    file.includes("\\") ||
    /^[A-Za-z]:/.test(file) ||
    file.split("/").some((part) => part === ".." || part === "." || !part)
  )
    problems.push({
      where: at,
      problem:
        "the file must be a path from the repository root, with forward slashes",
    });
  if (!Array.isArray(names) || !names.length)
    problems.push({
      where: at,
      problem: "a file must list the full names of its failing tests",
    });
  else
    for (const item of names as unknown[]) {
      const problem = nameProblem(item);
      if (problem) problems.push({ where: at, problem });
    }
  return problems;
}

/** A listed failure, as written: a test's name, or a hook's name with its failure text. */
interface Listed {
  name: string;
  failure?: string;
}

/** The listed failure an item spells, or undefined when it spells none. */
function listed(item: unknown): Listed | undefined {
  if (typeof item === "string") return { name: item };
  if (
    !isRecord(item) ||
    typeof item.name !== "string" ||
    typeof item.failure !== "string" ||
    Object.keys(item).some((key) => key !== "name" && key !== "failure")
  )
    return undefined;
  return { name: item.name, failure: item.failure };
}

/** What is wrong with one listed failure, if anything. */
function nameProblem(item: unknown): string | undefined {
  const entry = listed(item);
  if (!entry?.name.trim())
    return 'each failure is a test\'s full name, or a hook\'s as { name: "(unnamed)", failure: "<text its message holds>" }';
  if (!isUnnamed(entry.name))
    return entry.failure === undefined
      ? undefined
      : `${JSON.stringify(entry.name)} is a test, named by its name alone: only a hook's failure, ${UNNAMED}, records a failure text`;
  if (entry.failure === undefined)
    return `${JSON.stringify(entry.name)} is a hook's failure: record it as { name: ${JSON.stringify(entry.name)}, failure: "<text its message holds>" }, so it excuses no other hook that fails in the same scope`;
  if (entry.failure !== entry.failure.trim())
    return `the failure text of ${JSON.stringify(entry.name)} must not start or end with a space, which a message's text would have to repeat exactly`;
  if (entry.failure.length < MIN_FAILURE_TEXT)
    return `the failure text of ${JSON.stringify(entry.name)} must hold at least ${MIN_FAILURE_TEXT} characters, or it would match most messages`;
  return undefined;
}

/**
 * The baseline's entries, and every problem with it: its shape, a field's
 * value, a test recorded twice for one platform. An entry is kept only when
 * its group and file are sound, so a caller that refuses on any problem never
 * acts on part of a broken baseline.
 */
export function readBaseline(raw: string): {
  entries: BaselineEntry[];
  problems: BaselineProblem[];
} {
  let document: unknown;
  try {
    document = loadYaml(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { entries: [], problems: [{ where: "baseline", problem: reason }] };
  }
  if (
    !isRecord(document) ||
    document.version !== 1 ||
    !Array.isArray(document.groups) ||
    Object.keys(document).some((key) => key !== "version" && key !== "groups")
  )
    return {
      entries: [],
      problems: [
        {
          where: "baseline",
          problem:
            "the baseline must hold `version: 1` and a `groups` list, and nothing else",
        },
      ],
    };
  const read: Read = { entries: [], problems: [], seen: new Set() };
  document.groups.forEach((group: unknown, index: number) => {
    const where = `group ${index + 1}`;
    const found = groupProblems(group, where);
    read.problems.push(...found);
    if (found.length || !isRecord(group) || !isRecord(group.tests)) return;
    const { platform, issue, reason } = group as Omit<
      BaselineEntry,
      keyof TestId
    >;
    for (const [file, names] of Object.entries(group.tests))
      readFile(read, { platform, issue, reason, where, file }, names);
  });
  return { entries: read.entries, problems: read.problems };
}

/** What the baseline read so far: its entries, its problems, and each entry's key. */
interface Read {
  entries: BaselineEntry[];
  problems: BaselineProblem[];
  seen: Set<string>;
}

/** Read one file's listed failures into `read`, under its group's fields. */
function readFile(
  read: Read,
  at: Omit<BaselineEntry, "name"> & { where: string },
  names: unknown,
): void {
  const { where, ...fields } = at;
  const wrong = fileProblems(fields.file, names, where);
  read.problems.push(...wrong);
  if (wrong.length || !Array.isArray(names)) return;
  for (const item of names as unknown[]) {
    const { name, failure } = listed(item) as Listed;
    const key = JSON.stringify([fields.platform, fields.file, name, failure]);
    if (read.seen.has(key)) {
      read.problems.push({
        where: `${where}, ${fields.file}`,
        problem: `${JSON.stringify(name)} is recorded twice for ${fields.platform}`,
      });
      continue;
    }
    read.seen.add(key);
    read.entries.push({
      ...fields,
      name,
      ...(failure === undefined ? {} : { failure }),
    });
  }
}
