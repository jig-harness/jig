import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type BoundOptions,
  MARKDOWN_READ_LIMIT_MS,
} from "./bounded-markdown.ts";
import * as exits from "./test-helpers/expect-spawn-exit.ts";
const { expectSpawnExit: okExit, expectSpawnExitNot: notExit } = exits;
import * as reap from "./test-reap-children.ts";

type Docs = Record<string, string>;
type Env = Record<string, string | undefined>;
type RunExtra = { opts?: BoundOptions | undefined; env?: Env; base?: string };

const repoRoot = join(import.meta.dir, "..");
const proseDir =
  "modules/M2-generated-artifact-freshness/reference/prose-facts";
const tempRoot = fs.mkdtempSync(join(tmpdir(), "jig-bounded-md-"));
afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

const LINK_UNSUPPORTED = new Set([
  "EACCES",
  "EMLINK",
  "ENOSYS",
  "ENOTSUP",
  "EOPNOTSUPP",
  "EPERM",
  "EXDEV",
]);

function writeDocs(dir: string, docs: Docs): string[] {
  // Hard-link repeated bodies so many-file fixtures cost one file on disk;
  // fall back to copying when the filesystem does not allow hard links.
  const written = new Map<string, string>();
  let copiedBytes = 0;
  for (const [rel, body] of Object.entries(docs)) {
    const full = join(dir, rel);
    fs.mkdirSync(dirname(full), { recursive: true });
    const existing = written.get(body);
    if (existing !== undefined && existing !== full) {
      fs.rmSync(full, { force: true });
      try {
        fs.linkSync(existing, full);
      } catch (e) {
        if (!LINK_UNSUPPORTED.has((e as NodeJS.ErrnoException)?.code ?? "")) {
          throw e;
        }
        copiedBytes += Buffer.byteLength(body);
        if (copiedBytes > 1024 * 1024 * 1024) {
          throw new Error(
            `hard links are not possible in ${dir}, and copies would need more than 1 GiB`,
          );
        }
        fs.copyFileSync(existing, full);
      }
    } else {
      fs.writeFileSync(full, body);
      written.set(body, full);
    }
  }
  return Object.keys(docs);
}

const wHead = `import { parentPort, workerData } from "node:worker_threads";
const p = (workerData as { progress?: Int32Array })?.progress;
if (p instanceof Int32Array && p.length > 0) Atomics.store(p, 0, 0);\n`;
const makeWorker = (name: string, body: string) => {
  const file = join(tempRoot, "workers", name);
  writeDocs(dirname(file), { [name]: `${wHead}${body}\n` });
  return pathToFileURL(file).href;
};
const stallCode = `import { writeFileSync } from "node:fs";
if (process.env.JIG_TEST_READY_FILE) writeFileSync(process.env.JIG_TEST_READY_FILE, "1");
while (true) Atomics.load(p as Int32Array, 0);`;
const workers = {
  throwUrl: makeWorker(
    "throw.ts",
    'throw new Error("synthetic worker failure");',
  ),
  silentUrl: makeWorker("silent.ts", "parentPort?.close();"),
  exitZeroUrl: makeWorker("exit0.ts", "process.exit(0);"),
  stallUrl: makeWorker("stall.ts", stallCode),
};

const slowCode = `${"- ".repeat(512 * 1024)}\`x\`\n`;
const factsYaml =
  'facts:\n  - id: guides\n    files: "guides/**/*.md"\n    phrasings: ["N guides total"]\n';
const sharedAdopter = ["plugin/shared/guards.ts", "plugin/shared/outcome.ts"];
const SCRIPTS = [
  {
    name: "check-registered-facts",
    rule: "registered-fact",
    relPath: `${proseDir}/check-registered-facts.ts`,
    exportName: "checkRegisteredFacts",
    smallKind: "code" as const,
    parserStall: slowCode,
    postParserStall: "7 guides total\n".repeat(70_000) as string | undefined,
    okDoc: "There are 3 guides total.\n",
    badDoc: "There are 7 guides total.\n",
    longLine: (i: number) => `${i + 10} guides total`,
    longExpected: (i: number) =>
      `many.md:${i + 1}: [registered-fact] states "${i + 10} guides total", but guides (guides/**/*.md) has 3`,
    setup(dir: string, docs: Docs) {
      writeDocs(dir, {
        "guides/a.md": "a",
        "guides/b.md": "b",
        "guides/c.md": "c",
        "facts.yaml": factsYaml,
      });
      return ["facts.yaml", ...writeDocs(dir, docs)];
    },
    adopterFiles: [...sharedAdopter, `${proseDir}/check-registered-facts.ts`],
  },
  {
    name: "lint-derivable-counts",
    rule: "derivable-count",
    relPath: `${proseDir}/lint-derivable-counts.ts`,
    exportName: "lintDerivableCounts",
    smallKind: "code" as const,
    parserStall: slowCode,
    postParserStall: `${"7 guides total ".repeat(25_000)}\n` as
      | string
      | undefined,
    okDoc: "No tallies here.\n",
    badDoc: "There are 6 passes here.\n",
    longLine: (i: number) => `${i + 2} passes here`,
    longExpected: (i: number) =>
      `many.md:${i + 1}: [derivable-count] "${i + 2} passes" reads as a tally of a list the repository holds, with no check behind it`,
    setup: writeDocs,
    adopterFiles: [
      ...sharedAdopter,
      `${proseDir}/check-registered-facts.ts`,
      `${proseDir}/lint-derivable-counts.ts`,
    ],
  },
  {
    name: "check-md-links",
    rule: "md-links",
    relPath: "scripts/check-md-links.ts",
    exportName: "checkLinks",
    smallKind: "links" as const,
    parserStall: `${"- ".repeat(512 * 1024)}[a](b)\n`,
    postParserStall: undefined as string | undefined,
    okDoc: "# ok\n",
    badDoc: "[broken](missing.md)\n",
    longLine: (i: number) => `[missing ${i}](missing-${i}.md)`,
    longExpected: (i: number) =>
      `many.md:${i + 1}: [md-links] broken link to missing-${i}.md`,
    setup(dir: string, docs: Docs) {
      writeDocs(dir, docs);
      return [dir];
    },
    adopterFiles: ["scripts/check-md-links.ts"],
  },
];
type Spec = (typeof SCRIPTS)[number];

function spawnSpec(s: Spec, cwd: string, cliArgs: string[], ex: RunExtra = {}) {
  const base = ex.base ?? repoRoot;
  const script = pathToFileURL(join(base, s.relPath)).href;
  const cli = pathToFileURL(join(base, "lib/cli.ts")).href;
  const args =
    s.name === "check-md-links" ? [cwd, ex.opts] : [cliArgs, ex.opts];
  const code = `import { cli } from ${JSON.stringify(cli)};
import { ${s.exportName} } from ${JSON.stringify(script)};
cli(() => ${s.exportName}(...${JSON.stringify(args)}));`;
  const cmd = ex.opts
    ? [process.execPath, "-e", code]
    : [process.execPath, join(base, s.relPath), ...cliArgs];
  const env: Env = { ...process.env, ...ex.env };
  if (!ex.env?.GITHUB_ACTIONS) delete env.GITHUB_ACTIONS;
  return Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
}
async function collect(p: ReturnType<typeof spawnSpec>) {
  const [exitCode, stdout, stderr] = await Promise.all([
    p.exited,
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}
async function killIfAlive(p: ReturnType<typeof spawnSpec>) {
  if (p.exitCode === null) {
    p.kill("SIGKILL");
    await p.exited;
  }
}
async function runSpec(s: Spec, dir: string, docs: Docs, ex: RunExtra = {}) {
  const start = performance.now();
  const proc = spawnSpec(s, dir, s.setup(dir, docs), ex);
  const cap = new Map<string, reap.Identity>();
  let sampler: Promise<unknown> | undefined;
  const t = setTimeout(() => {
    sampler = reap.recordDescendants(proc.pid, cap);
  }, 200);
  t.unref();
  try {
    const out = await collect(proc);
    clearTimeout(t);
    if (sampler !== undefined) await sampler;
    return { ...out, elapsedMs: performance.now() - start, pid: proc.pid, cap };
  } finally {
    clearTimeout(t);
    await killIfAlive(proc);
  }
}
async function waitUntil(pred: () => boolean, ms: number): Promise<boolean> {
  for (const end = performance.now() + ms; performance.now() < end; ) {
    if (pred()) return true;
    await Bun.sleep(30);
  }
  return false;
}

const isGone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return true;
    throw e;
  }
};
async function noKids(
  pid: number,
  cap: Map<string, reap.Identity>,
  label: string,
) {
  expect(await reap.recordDescendants(pid, cap), `${label} readable`).toBe(
    true,
  );
  expect([...cap.values()], `${label} tracked`).toEqual([]);
  expect(await reap.captureDescendants(pid), `${label} live`).toEqual([]);
}

async function gone(
  pid: number,
  cap: Map<string, reap.Identity>,
  label: string,
) {
  expect(await waitUntil(() => isGone(pid), 5_000), `${label} gone`).toBe(true);
  await noKids(pid, cap, label);
}
// Keep calibration, single run (<= limitMs), many run (<= limitMs + 5 s slack),
// and setup/spawns (4 s) inside the 30 s test timeout: calMs + 2*limitMs + 9 s <= 30 s.
const MANY_TEST_TIMEOUT_MS = 30_000;
const MANY_MIN_LIMIT_MS = 1_000;
const MANY_MAX_LIMIT_MS = 8_000;
const MANY_OVERHEAD_MS = 9_000;
const MANY_MIN_MARGIN = 6;
const MANY_CAL_TIMEOUT_MS =
  MANY_TEST_TIMEOUT_MS - MANY_OVERHEAD_MS - 2 * MANY_MIN_LIMIT_MS;
// 256 MiB in 60 ms requires >4.2 GiB/s of Markdown parsing (multi-pass reads
// and writes hit single-core DRAM bandwidth ~20-40 GB/s), so a real parser
// cannot finish in 60 ms; stop here so a broken parser never exhausts host RAM.
const MANY_MAX_CAL_MIB = 256;
const MANY_MAX_CAL_BYTES = MANY_MAX_CAL_MIB * 1024 * 1024;
const MANY_CAL_UNJUDGED = `no file of up to ${MANY_MAX_CAL_MIB} MiB reached 60 ms: the parser answers without reading, or this machine cannot be judged`;

// Calibrate in a plain `bun` subprocess (not `bun test`, which runs ~2x slower
// than the spawned script) with wide margins on both sides so a >5x speed swing
// between calibration and run still passes one file and times out across many.
function calibrateSmall(kind: "code" | "links") {
  const tail = kind === "code" ? "`x`\n" : "[a](b)\n";
  const mod = pathToFileURL(
    join(
      import.meta.dir,
      kind === "code" ? "markdown-code.ts" : "markdown-links.ts",
    ),
  ).href;
  const fnName = kind === "code" ? "blankCode" : "markdownLinks";
  const maxN = Math.floor((MANY_MAX_CAL_BYTES - tail.length) / 2);
  const script = `import { ${fnName} as fn } from ${JSON.stringify(mod)};
const tail = ${JSON.stringify(tail)};
fn("- ".repeat(256) + tail);
let found = false;
for (let n = 256; n <= ${maxN}; n = n === ${maxN} ? ${maxN} + 1 : Math.min(${maxN}, Math.round(n * Math.SQRT2))) {
  const content = "- ".repeat(n) + tail;
  const t = [0, 1, 2].map(() => {
    const s = performance.now();
    fn(content);
    return performance.now() - s;
  });
  const ms = t.sort((a, b) => a - b)[1] ?? 0;
  if (ms >= 60) {
    console.log(JSON.stringify({ n, ms }));
    found = true;
    break;
  }
}
if (!found) {
  console.error(${JSON.stringify(MANY_CAL_UNJUDGED)});
  process.exitCode = 1;
}`;
  const calStart = performance.now();
  const proc = Bun.spawnSync([process.execPath, "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: MANY_CAL_TIMEOUT_MS,
  });
  const calMs = performance.now() - calStart;
  if (proc.exitedDueToTimeout) {
    throw new Error(
      `${MANY_CAL_UNJUDGED} (calibration timed out after ${MANY_CAL_TIMEOUT_MS / 1_000} s)`,
    );
  }
  if (proc.exitCode !== 0) {
    const detail = proc.stderr.toString().trim();
    throw new Error(
      detail === MANY_CAL_UNJUDGED
        ? MANY_CAL_UNJUDGED
        : `calibrateSmall failed: ${detail || `signal ${proc.signalCode}`}`,
    );
  }
  const { n, ms } = JSON.parse(proc.stdout.toString()) as {
    n: number;
    ms: number;
  };
  const maxLimitMs = Math.min(
    MANY_MAX_LIMIT_MS,
    Math.floor((MANY_TEST_TIMEOUT_MS - calMs - MANY_OVERHEAD_MS) / 2),
  );
  if (maxLimitMs < MANY_MIN_LIMIT_MS || ms * MANY_MIN_MARGIN > maxLimitMs) {
    throw new Error(
      `this machine is too slow to judge: one file measured ${ms.toFixed(1)} ms (calibration ${Math.round(calMs)} ms), leaving at most ${Math.max(0, maxLimitMs)} ms for the shared limit inside the ${MANY_TEST_TIMEOUT_MS / 1_000} s test`,
    );
  }
  const limitMs = Math.min(
    maxLimitMs,
    Math.max(MANY_MIN_LIMIT_MS, Math.round(ms * 12)),
  );
  return {
    content: `${"- ".repeat(n)}${tail}`,
    limitMs,
    count: Math.ceil((limitMs * 30) / ms),
  };
}

test("default reading limit is 60 seconds", () => {
  expect(MARKDOWN_READ_LIMIT_MS).toBe(60_000);
});

for (const spec of SCRIPTS) {
  const mk = (tag: string) =>
    fs.mkdtempSync(join(tempRoot, `${spec.name}-${tag}-`));
  const run = (dir: string, docs: Docs, ex?: RunExtra) =>
    runSpec(spec, dir, docs, ex);

  test(`${spec.name}: stalls exit 2 in limit + 5 s, name file, hide partial findings, leave no process`, async () => {
    const stalls: Array<[string, string]> = [["parser", spec.parserStall]];
    if (spec.postParserStall)
      stalls.push(["post-parser", spec.postParserStall]);
    const lim = { limitMs: 1_000 };
    for (const [kind, slowBody] of stalls) {
      const dir = mk(kind);
      const docs = { "a-bad.md": spec.badDoc, "docs/slow.md": slowBody };
      const res = await run(dir, docs, { opts: lim });
      okExit(res, 2, kind);
      expect(res.elapsedMs).toBeLessThan(6_000);
      expect(res.stderr).toContain(
        `${spec.rule}: could not check: reading the Markdown files took longer than 1 s; stopped in docs/slow.md; give the check fewer files per run`,
      );
      expect(res.stderr).not.toContain("a-bad.md");
      expect(res.stdout).toBe("");
      await gone(res.pid, res.cap, `${spec.name} ${kind}`);

      if (kind === "parser") {
        const env = { GITHUB_ACTIONS: "true" };
        const ci = await run(dir, docs, { opts: lim, env });
        okExit(ci, 2, "GITHUB_ACTIONS");
        const lines = ci.stdout.trim().split("\n").filter(Boolean);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(
          `::error title=${spec.rule}%3A could not check::`,
        );
        expect(lines[0]).toContain("stopped in docs/slow.md");
        expect(ci.stdout).not.toContain("a-bad.md");
      }
    }
  }, 30_000);

  test(`${spec.name}: many small crafted files pass alone and hit the shared limit together`, async () => {
    const { content, limitMs, count } = calibrateSmall(spec.smallKind);
    const oneDir = mk("one");
    if (spec.smallKind === "links") fs.writeFileSync(join(oneDir, "b"), "ok\n");
    const opts = { limitMs };
    okExit(await run(oneDir, { "small-0.md": content }, { opts }), 0, "single");

    const manyDir = mk("many");
    const docs: Docs = {};
    if (spec.smallKind === "links") writeDocs(manyDir, { "many/b": "ok\n" });
    for (let i = 0; i < count; i++) docs[`many/small-${i}.md`] = content;
    const res = await run(manyDir, docs, { opts });
    okExit(res, 2, "many");
    expect(res.elapsedMs).toBeLessThan(limitMs + 5_000);
    const pat = `${spec.rule}: could not check: reading the Markdown files took longer than .+ s; stopped in many/small-[1-9]\\d*\\.md; give the check fewer files per run`;
    expect(res.stderr).toMatch(new RegExp(pat));
  }, 30_000);

  test(`${spec.name}: worker throw and silent exit give exit 2, never 0`, async () => {
    const dir = mk("fault");
    const cases = [
      ["throw", workers.throwUrl, "synthetic worker failure"],
      ["silent", workers.silentUrl, "ended without an answer"],
      ["exit 0", workers.exitZeroUrl, "ended without an answer"],
    ] as const;
    for (const [label, workerUrl, detail] of cases) {
      const opts = { limitMs: 5_000, workerUrl };
      const res = await run(dir, { "doc.md": spec.okDoc }, { opts });
      okExit(res, 2, label);
      expect(res.stderr, label).toContain(
        `${spec.rule}: could not check: reading doc.md failed:`,
      );
      expect(res.stderr, label).toContain(detail);
    }
  }, 20_000);

  test(`${spec.name}: ordinary files and long output (> 100 KiB) keep exact output and exit codes`, async () => {
    okExit(await run(mk("ok"), { "ok.md": spec.okDoc }), 0, "ok");

    const body = `${Array.from({ length: 1_200 }, (_, i) => spec.longLine(i)).join("\n")}\n`;
    const res = await run(mk("long"), { "many.md": body });
    okExit(res, 1, "long");
    expect(res.stderr.length).toBeGreaterThan(100_000);
    const lines = res.stderr
      .trim()
      .split("\n")
      .filter((l) => l.includes(`[${spec.rule}]`));
    const expected = Array.from({ length: 1_200 }, (_, i) =>
      spec.longExpected(i),
    );
    expect(lines).toEqual(expected);

    if (spec.name === "check-registered-facts") {
      const dir = mk("cmd");
      const cmd = `"${process.execPath.replaceAll("\\", "/")}" -e "Bun.sleepSync(900);console.log(3)"`;
      const yaml = `facts:\n  - id: guides\n    command: ${JSON.stringify(cmd)}\n    phrasings: ["N guides total"]\n`;
      writeDocs(dir, { "slow-cmd.yaml": yaml, "ok.md": spec.okDoc });
      const opts = { limitMs: 500 };
      const p = spawnSpec(spec, dir, ["slow-cmd.yaml", "ok.md"], { opts });
      const out = await collect(p);
      okExit(out, 0, "command outside limit");
      expect(out.stdout).toContain("guides derives to 3");
    }
  }, 20_000);

  test(`${spec.name}: no process is left after SIGTERM or SIGKILL`, async () => {
    const dir = mk("kill");
    const cliArgs = spec.setup(dir, { "doc.md": spec.okDoc });
    const opts = { limitMs: 30_000, workerUrl: workers.stallUrl };
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const ready = join(dir, `ready-${signal}`);
      const env = { JIG_TEST_READY_FILE: ready };
      const proc = spawnSpec(spec, dir, cliArgs, { opts, env });
      const cap = new Map<string, reap.Identity>();
      try {
        const up = await waitUntil(() => fs.existsSync(ready), 10_000);
        expect(up, `${signal} ready`).toBe(true);
        await noKids(proc.pid, cap, `${signal} running`);
        const t0 = performance.now();
        proc.kill(signal);
        const out = await collect(proc);
        expect(performance.now() - t0).toBeLessThan(5_000);
        notExit(out, 0, signal);
        await gone(proc.pid, cap, `${signal} after`);
      } finally {
        await killIfAlive(proc);
      }
    }
  }, 30_000);

  test(`${spec.name}: copy without node_modules runs and enforces the limit`, async () => {
    const adopter = fs.mkdtempSync(join(tempRoot, `adopter ${spec.name} `));
    const libOk = (p: string) =>
      !/(?:^|[/\\])(?:test-|test-helpers)|\.test\.ts$/.test(p);
    fs.cpSync(join(repoRoot, "lib"), join(adopter, "lib"), {
      recursive: true,
      filter: libOk,
    });
    for (const rel of spec.adopterFiles)
      fs.cpSync(join(repoRoot, rel), join(adopter, rel), { recursive: true });
    expect(fs.existsSync(join(adopter, "node_modules"))).toBe(false);
    expect(fs.existsSync(join(adopter, "package.json"))).toBe(false);
    const ad = (sub: string, docs: Docs, opts?: BoundOptions) =>
      run(join(adopter, sub), docs, { base: adopter, opts });
    okExit(await ad("ok", { "doc.md": spec.okDoc }), 0, "ok");
    const bad = await ad("bad", { "doc.md": spec.badDoc });
    okExit(bad, 1, "finding");
    expect(bad.stderr).toContain(`[${spec.rule}]`);
    const slow = await ad(
      "slow",
      { "docs/slow.md": spec.parserStall },
      { limitMs: 1_000 },
    );
    okExit(slow, 2, "timeout");
    expect(slow.elapsedMs).toBeLessThan(6_000);
    expect(slow.stderr).toContain("stopped in docs/slow.md");
  }, 30_000);
}
