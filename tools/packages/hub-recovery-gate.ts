#!/usr/bin/env bun
/**
 * Run the whole recovery gate of the hosted Hub and archive its evidence. Each
 * scenario runs in child processes of its own, and all of them run even after
 * one failed. What each proves is in tools/packages/README.md.
 *
 * Usage: bun tools/packages/hub-recovery-gate.ts [--archive <dir>]
 *   [--within <seconds>] [--json]
 *
 * The whole run ends within --within seconds (1800 unless given): what still
 * runs then is stopped and fails, and the evidence is written all the same.
 *
 * Exits 0 when every scenario passed, 1 when one failed, is missing, ran no
 * test or skipped a required one, and 2 when it could not run.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import {
  digestFiles,
  EvidenceError,
  findRoot,
  listPackages,
  packageDigests,
} from "./evidence.ts";
import {
  type Child,
  type ChildResult,
  failedChild,
  runChild,
} from "./hub-recovery-gate/child-run.ts";
import { generateProtocol } from "./hub-server-install.ts";
import { inputFiles } from "./inputs.ts";

const USAGE =
  "usage: bun tools/packages/hub-recovery-gate.ts [--archive <dir>] [--within <seconds>] [--json]";
const HERE = "tools/packages/hub-recovery-gate";
const REPORT = "report.json";
const ARCHIVES = ".context/hub-recovery-gate";
/** How many of the slowest cases the evidence names. */
const SLOWEST = 5;
const WITHIN_SEC = 1_800;

export interface Scenario {
  /** Also the name of its directory in the archive. */
  readonly name: string;
  readonly children: readonly Child[];
}

const suite = (path: string): Child => ({ kind: "suite", path });

const SCENARIOS: readonly Scenario[] = [
  { name: "bootstrap", children: [suite(`${HERE}/bootstrap.test.ts`)] },
  {
    name: "restore",
    children: [
      suite(`${HERE}/drill.test.ts`),
      suite(`${HERE}/log-damage.test.ts`),
      suite(`${HERE}/old-backup.test.ts`),
    ],
  },
  { name: "probe-owner", children: [suite(`${HERE}/probe-owner.test.ts`)] },
  { name: "fresh-clone", children: [suite(`${HERE}/fresh-clone.test.ts`)] },
  {
    name: "model-replay",
    children: [
      { kind: "check", path: "tools/formal/check-hub-replay.ts" },
      suite("tools/formal/hub-recovery-replay/"),
    ],
  },
];

/** Nothing of this machine or its secrets may reach the archive. */
export function redact(text: string, root: string): string {
  const places = [
    [root, "<repository>"],
    [tmpdir(), "<tmp>"],
    [homedir(), "~"],
  ] as const;
  return places
    .reduce((left, [path, name]) => left.replaceAll(path, name), text)
    .replace(/\bpostgres(?:ql)?:\/\/[^\s"'`]+/g, "<postgres>")
    .replace(
      /-----BEGIN ([A-Z ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g,
      "<private key>",
    )
    .replace(/\bBearer\s+[^\s"'`]+/g, "Bearer <token>");
}

function git(root: string, ...args: string[]): string {
  const run = Bun.spawnSync(["git", "--no-pager", ...args], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0)
    throw new EvidenceError(`git ${args[0]}: ${run.stderr.toString().trim()}`);
  return run.stdout.toString().trim();
}

/** What the evidence was made from, read before anything runs. */
function readOrigin(root: string) {
  const tree = (dir: string) =>
    digestFiles(join(root, dir), inputFiles(join(root, dir)));
  return {
    source: {
      commit: git(root, "rev-parse", "HEAD"),
      dirty: git(root, "status", "--porcelain") !== "",
    },
    tools: {
      bun: `${Bun.version}+${Bun.revision.slice(0, 9)}`,
      git: git(root, "--version").replace("git version ", ""),
      platform: `${process.platform}-${process.arch}`,
    },
    inputs: {
      packages: packageDigests(root, listPackages(root)).digests,
      directories: Object.fromEntries(
        ["tools", "lib", "formal", "design/hub-storage"].map((dir) => [
          dir,
          tree(dir),
        ]),
      ),
      lockfile: digestFiles(root, ["bun.lock"]),
    },
  };
}

const slowest = ({ cases }: ChildResult) =>
  [...cases].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST);

interface Outcome {
  readonly name: string;
  readonly status: "passed" | "failed";
  readonly wallMs: number;
  readonly children: readonly ChildResult[];
}

/** The counts and times of one child, without its output. */
function summary(child: ChildResult) {
  const { output: _output, cases, ...rest } = child;
  const count = (status: string) =>
    cases.filter((each) => each.status === status).length;
  return {
    ...rest,
    passed: count("passed"),
    failed: count("failed"),
    skipped: cases
      .filter(({ status }) => status === "skipped")
      .map(({ name }) => name),
    slowest: slowest(child).map(({ name, ms }) => ({ name, ms })),
  };
}

function writeScenario(
  root: string,
  archive: string,
  outcome: Outcome,
  about: object,
) {
  const dir = join(archive, outcome.name);
  mkdirSync(dir, { recursive: true });
  const { name, status, wallMs, children } = outcome;
  const write = (file: string, text: string) =>
    writeFileSync(join(dir, file), redact(text, root));
  write(
    "evidence.json",
    `${JSON.stringify(
      { scenario: name, status, wallMs, ...about, runs: children.map(summary) },
      null,
      2,
    )}\n`,
  );
  for (const [at, { command, output }] of children.entries())
    write(`output-${at + 1}.log`, `$ ${command}\n${output}`);
}

/** Run one child in a scratch directory of its own. A runner that breaks is a
 * failure of this child, so the others still run. */
async function runIsolated(
  root: string,
  child: Child,
  env: Record<string, string | undefined>,
  deadlineSec: number,
): Promise<ChildResult> {
  const scratch = mkdtempSync(join(tmpdir(), "jig-recovery-gate-"));
  try {
    return await runChild(root, child, scratch, env, deadlineSec);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failedChild(child, `child runner failed: ${reason}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export type GateReport = Awaited<ReturnType<typeof runGate>>;

/** Run every scenario in turn and write one directory of evidence for each. */
export async function runGate(
  root: string,
  archive: string,
  scenarios: readonly Scenario[] = SCENARIOS,
  env: Record<string, string | undefined> = process.env,
  withinSec = WITHIN_SEC,
) {
  if (existsSync(archive) && readdirSync(archive).length > 0)
    throw new EvidenceError(`the archive directory is not empty: ${archive}`);
  mkdirSync(archive, { recursive: true });
  const about = {
    startedAt: Temporal.Now.instant().toString(),
    postgres: Boolean(env.JIG_HUB_POSTGRES_TEST_URL),
    ...readOrigin(root),
  };
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const secondsLeft = () =>
    Math.max(1, Math.floor(withinSec - elapsed() / 1_000));
  const outcomes: Outcome[] = [];
  let firstFailureMs: number | null = null;
  for (const { name, children } of scenarios) {
    const begun = elapsed();
    const results: ChildResult[] = [];
    for (const child of children) {
      const result = await runIsolated(root, child, env, secondsLeft());
      results.push(result);
      if (result.status === "failed") firstFailureMs ??= elapsed();
    }
    const outcome: Outcome = {
      name,
      status: results.every(({ status }) => status === "passed")
        ? "passed"
        : "failed",
      wallMs: elapsed() - begun,
      children: results,
    };
    writeScenario(root, archive, outcome, about);
    outcomes.push(outcome);
  }
  const chain = outcomes.toSorted((a, b) => b.wallMs - a.wallMs)[0];
  const run = chain?.children.toSorted((a, b) => b.wallMs - a.wallMs)[0];
  const report = {
    ok: outcomes.length > 0 && outcomes.every((o) => o.status === "passed"),
    ...about,
    wallMs: elapsed(),
    firstFailureMs,
    /** The longest scenario, its longest run and that run's longest case. */
    slowestChain: chain && {
      scenario: chain.name,
      wallMs: chain.wallMs,
      command: run?.command,
      case: run && slowest(run)[0],
    },
    scenarios: outcomes.map(({ name, status, wallMs, children }) => ({
      name,
      status,
      wallMs,
      problems: children.flatMap(({ command, problems }) =>
        problems.map((problem) => `${command}: ${problem}`),
      ),
      notRun: children.flatMap(({ cases }) =>
        cases.filter((c) => c.status === "skipped").map((c) => c.name),
      ),
    })),
  };
  writeFileSync(
    join(archive, REPORT),
    redact(`${JSON.stringify(report, null, 2)}\n`, root),
  );
  return report;
}

const seconds = (ms: number) => `${(ms / 1_000).toFixed(1)} s`;

export function formatReport(report: GateReport): string {
  const { slowestChain: chain, firstFailureMs } = report;
  const lines = report.scenarios.flatMap(
    ({ name, status, wallMs, problems, notRun }) => [
      `${status === "passed" ? "pass" : "FAIL"}  ${name.padEnd(14)} ${seconds(wallMs)}`,
      ...problems.map((problem) => `      ${problem}`),
      ...(status === "passed" && notRun.length > 0
        ? [
            `      ${notRun.length} PostgreSQL cases not run: JIG_HUB_POSTGRES_TEST_URL is not set`,
          ]
        : []),
    ],
  );
  return [
    ...lines,
    `total ${seconds(report.wallMs)}`,
    `first failure ${firstFailureMs === null ? "none" : `after ${seconds(firstFailureMs)}`}`,
    ...(chain
      ? [
          `slowest chain ${chain.scenario} ${seconds(chain.wallMs)} > ${chain.command}${chain.case ? ` > ${chain.case.name} ${seconds(chain.case.ms)}` : ""}`,
        ]
      : []),
  ].join("\n");
}

async function main(args: string[]): Promise<number> {
  const { values } = strictOptions(
    {
      args,
      options: {
        archive: { type: "string" },
        within: { type: "string" },
        json: { type: "boolean" },
      },
    },
    USAGE,
  );
  if (values.archive === "")
    throw new EvidenceError(`--archive needs a value\n${USAGE}`);
  const within = Number(values.within ?? WITHIN_SEC);
  if (!Number.isSafeInteger(within) || within < 1)
    throw new EvidenceError(`--within needs whole seconds\n${USAGE}`);
  const root = findRoot(import.meta.dirname);
  const stamp = Temporal.Now.instant()
    .toString({ smallestUnit: "second" })
    .replaceAll(":", "");
  const archive = values.archive
    ? resolve(values.archive)
    : join(root, ARCHIVES, stamp);
  // The programs are built from it, and a checkout may have none or an old one.
  await generateProtocol();
  const report = await runGate(root, archive, SCENARIOS, process.env, within);
  console.log(
    values.json
      ? readFileSync(join(archive, REPORT), "utf8").trimEnd()
      : `${formatReport(report)}\nevidence ${archive}`,
  );
  return report.ok ? 0 : 1;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
