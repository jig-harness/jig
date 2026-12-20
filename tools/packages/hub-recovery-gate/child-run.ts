// Scope: one child of the recovery gate: run a test suite or a check in a
// process of its own, and read from its report what ran, what was skipped, what
// failed and how long each case took. A child that says nothing has not passed.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isRecord } from "../../../lib/record.ts";
import { runRooted } from "../child.ts";

/** A suite is a test file or a directory of them. A check prints one JSON
 * report with `ok`, its `stages` and its `faults`. */
export interface Child {
  readonly kind: "suite" | "check";
  readonly path: string;
}

interface Case {
  readonly name: string;
  readonly ms: number;
  readonly status: "passed" | "failed" | "skipped";
}

type Facts = Record<string, unknown>;

export interface ChildResult {
  readonly command: string;
  readonly status: "passed" | "failed";
  /** Why it did not pass, one line each. */
  readonly problems: readonly string[];
  readonly wallMs: number;
  readonly cases: readonly Case[];
  /** What the run itself established, such as an epoch or a deadline. */
  readonly facts: readonly Facts[];
  readonly output: string;
}

/** Cases that need a PostgreSQL server may be left out where there is none. */
const NEEDS_POSTGRES = /PostgreSQL/;

const unescaped = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code: string) =>
      String.fromCodePoint(Number(code)),
    )
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");

/** The cases of a JUnit report, as Bun writes it. */
export function readCases(xml: string): Case[] {
  return [
    ...xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g),
  ].map(([, attributes = "", body = ""]) => {
    const read = (name: string) =>
      new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1] ?? "";
    return {
      // Bun lists the enclosing blocks of a case from the innermost out.
      name: [
        ...unescaped(read("classname")).split(" > ").reverse(),
        unescaped(read("name")),
      ]
        .filter((part) => part !== "")
        .join(" > "),
      ms: Math.round(Number(read("time")) * 1_000),
      status: /<(?:failure|error)\b/.test(body)
        ? "failed"
        : /<skipped\b/.test(body)
          ? "skipped"
          : "passed",
    };
  });
}

/** Each stage and each seeded fault of a check counts as one case. */
function checkCases(report: unknown): { ok: boolean; cases: Case[] } {
  if (
    !isRecord(report) ||
    !Array.isArray(report.stages) ||
    !Array.isArray(report.faults)
  )
    return { ok: false, cases: [] };
  const listed = (
    name: "stages" | "faults",
    read: (row: Record<string, unknown>) => { name: string; passed: boolean },
  ) => {
    const rows = report[name];
    if (!Array.isArray(rows) || rows.some((row) => !isRecord(row))) return [];
    return rows.map(
      (row): Case => ({
        name: read(row).name,
        ms: typeof row.ms === "number" ? Math.round(row.ms) : 0,
        status: read(row).passed ? "passed" : "failed",
      }),
    );
  };
  const stages = listed("stages", ({ name, failures }) => ({
    name: String(name),
    passed: Array.isArray(failures) && failures.length === 0,
  }));
  const faults = listed("faults", ({ fault, layer, caught }) => ({
    name: `${String(fault)} in ${String(layer)}`,
    passed: caught === true,
  }));
  return {
    ok:
      report.ok === true &&
      stages.length === report.stages.length &&
      faults.length === report.faults.length,
    cases: [...stages, ...faults],
  };
}

/** A check that names no stage, or tried no fault, has shown nothing. Which
 * faults it must try is the check's own rule. */
const missingRows = (report: unknown): string[] =>
  ["stages", "faults"]
    .filter((name) => {
      const rows = isRecord(report) ? report[name] : undefined;
      return !Array.isArray(rows) || rows.length === 0;
    })
    .map((name) => `reported no ${name}`);

const readText = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8") : "";

/** Facts are whole JSON lines that the suite appended. */
const readFacts = (file: string): Facts[] =>
  readText(file)
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

function judged(
  cases: readonly Case[],
  ended: { code: number; timedOut: boolean; reported: boolean; ok: boolean },
  postgres: boolean,
  deadlineSec: number,
): string[] {
  const named = (status: Case["status"]) =>
    cases.filter((each) => each.status === status).map(({ name }) => name);
  const skipped = named("skipped").filter(
    (name) => postgres || !NEEDS_POSTGRES.test(name),
  );
  const problems = [
    ...named("failed").map((name) => `failed: ${name}`),
    ...skipped.map((name) => `skipped: ${name}`),
  ];
  if (named("passed").length + named("failed").length === 0)
    problems.push("ran no test");
  if (ended.timedOut) problems.push(`ran longer than ${deadlineSec} s`);
  else if (!ended.reported) problems.push("ended without a whole report");
  else if (problems.length === 0 && (ended.code !== 0 || !ended.ok))
    problems.push(`exited ${ended.code} without naming a failure`);
  return problems;
}

export const commandOf = ({ kind, path }: Child) =>
  kind === "suite" ? `bun test ${path}` : `bun ${path} --json`;

export const failedChild = (child: Child, problem: string): ChildResult => ({
  command: commandOf(child),
  status: "failed",
  problems: [problem],
  wallMs: 0,
  cases: [],
  facts: [],
  output: "",
});

/** Run one child from `root` for at most `deadlineSec` seconds, with its
 * reports in the empty directory `scratch`. */
export async function runChild(
  root: string,
  child: Child,
  scratch: string,
  env: Record<string, string | undefined>,
  deadlineSec: number,
): Promise<ChildResult> {
  const suite = child.kind === "suite";
  if (!existsSync(resolve(root, child.path)))
    return failedChild(child, `missing: ${child.path}`);
  const junit = join(scratch, "junit.xml");
  const facts = join(scratch, "facts.jsonl");
  const started = performance.now();
  const run = await runRooted(
    [
      process.execPath,
      ...(suite
        ? ["test", "--reporter=junit", `--reporter-outfile=${junit}`]
        : []),
      child.path.startsWith("/") ? child.path : `./${child.path}`,
      ...(suite ? [] : ["--json"]),
    ],
    {
      cwd: root,
      // A suite that is stopped cannot remove its folders, so they go with
      // the scratch directory.
      env: { ...env, TMPDIR: scratch, JIG_RECOVERY_GATE_FACTS: facts },
      timeoutSec: deadlineSec,
    },
  );
  const wallMs = Math.round(performance.now() - started);
  let found = { ok: true, cases: readCases(readText(junit)) };
  const unread: string[] = [];
  if (!suite)
    try {
      const report: unknown = JSON.parse(run.stdout);
      found = checkCases(report);
      unread.push(...missingRows(report));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      found = { ok: false, cases: [] };
      unread.push("printed no JSON report");
    }
  const problems = [
    ...unread,
    ...judged(
      found.cases,
      { ...run, ok: found.ok },
      Boolean(env.JIG_HUB_POSTGRES_TEST_URL),
      deadlineSec,
    ),
  ];
  return {
    command: commandOf(child),
    status: problems.length === 0 ? "passed" : "failed",
    problems,
    wallMs,
    cases: found.cases,
    facts: readFacts(facts),
    // A check's report says why a case failed, and what it printed instead.
    output: run.output,
  };
}
