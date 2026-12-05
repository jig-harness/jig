/**
 * A defect that stops a repository's turn after it started reading but
 * before the plan built its needs leaves that repository's part of the line
 * as the tick before read it: its needs stay, the line says it is incomplete
 * with the time of the reading it keeps, and the next tick that reads it
 * whole replaces that part.
 */
import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import { refusedRepos } from "../lib/line-unread.ts";
import type { TickReceipt } from "../receipts.ts";
import { SLUG, type World, world } from "./fixtures.ts";
import { earlierRecord, machineFile } from "./launch-fixtures.ts";

const DISPATCH = resolve(import.meta.dir, "..");
const JIG = resolve(import.meta.dir, "../../jig.ts");
let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

interface Ran {
  receipt: TickReceipt;
  line: LineSnapshot;
}

const PLAIN = "dispatch: {}\n";
/** A changelog turns the release station on for a host that notifies. */
const RELEASING = "changelog:\n  file: CHANGELOG.md\ndispatch: {}\n";

/** Where the defect is thrown: the module, its function, the phase the receipt names, and the repository's configuration. */
const DEFECTS = [
  // Part of the reads, after the tracker, the forge and the sessions.
  ["overlap-observe", "readOverlapFacts", "observe", PLAIN],
  // `--apply`'s work on the ledgers before the plan.
  ["refresh-converged", "refreshConverged", "apply", PLAIN],
  // The plan itself, before it built anything.
  ["tick-plan", "planObserved", "plan", PLAIN],
  // The release needs, which the plan adds after the rest.
  ["release-needs", "releaseNeedActions", "plan", RELEASING],
] as const;

/** A tick whose `name` in `module` throws, before it runs, when `JIG_TEST_DEFECT` is set. */
function tickEntry(w: World, module: string, name: string): string {
  const entry = join(w.root, "reading-defect.ts");
  writeFileSync(
    entry,
    `import { mock } from "bun:test";
const path = ${JSON.stringify(`${DISPATCH}/lib/${module}.ts`)};
const real = await import(path);
const original = real.${name};
mock.module(path, () => ({ ...real, ${name}: (...args) => {
  if (process.env.JIG_TEST_DEFECT === "1") throw new Error("injected defect");
  return original(...args);
} }));
const { runTick } = await import(${JSON.stringify(`${DISPATCH}/tick.ts`)});
const { readLine } = await import(${JSON.stringify(`${DISPATCH}/lib/line-store.ts`)});
const { readMachineConfig } = await import(${JSON.stringify(`${DISPATCH}/lib/machine-config.ts`)});
const read = readMachineConfig();
if (!read.ok) throw new Error(read.failure.reason);
const machine = read.value;
if (machine === null) throw new Error("no machine file");
const result = await runTick({ repos: process.argv.slice(2), machine });
if ("held" in result) process.exit(3);
const line = readLine();
if (!line.ok || line.value === null) throw new Error("no line");
console.log(JSON.stringify({ receipt: result.receipt, line: line.value }));
process.exit(result.receipt.exitStatus);
`,
  );
  return entry;
}

async function run(
  w: World,
  entry: string,
  defect: boolean,
  exit: number,
): Promise<Ran> {
  const r = await w.dispatch(
    [w.repo],
    entry,
    defect ? { JIG_TEST_DEFECT: "1" } : {},
  );
  expectSpawnExit(r, exit);
  return JSON.parse(r.stdout) as Ran;
}

for (const [module, name, phase, config] of DEFECTS) {
  it(`keeps a repository's needs from the tick before when ${name} throws in the ${phase} phase before they are planned, names that reading, and lets the next whole read replace it`, async () => {
    const w = world();
    current = w;
    w.setConfig(config);
    machineFile(w, [], {}, ["notify"]);
    const record = earlierRecord(w, {
      id: "20261030T200000Z-aaaaaaaa",
      account: "a",
      repo: SLUG,
      attempts: [
        { at: "2026-10-30T20:00:00.000Z", outcome: "sent", detail: "started" },
      ],
    });
    const entry = tickEntry(w, module, name);
    const known = (line: LineSnapshot) =>
      line.needs.find((n) => n.stuckRecord === record.id);

    const first = await run(w, entry, false, 0);
    expect(known(first.line)).toBeDefined();
    expect(refusedRepos(first.line)).toEqual([]);

    const second = await run(w, entry, true, 1);
    expect(second.receipt.repos[0]?.defect?.phase).toBe(phase);
    expect(second.receipt.repos[0]?.section).not.toBeNull();
    expect(second.receipt.repos[0]?.planned).toBeUndefined();
    expect(known(second.line)).toEqual(known(first.line));
    const entryOf = second.line.repos.find((r) => r.path === w.repo);
    expect(entryOf).toMatchObject({
      unobserved: true,
      runId: first.receipt.runId,
      readAt: first.receipt.startedAt,
      triedAt: second.receipt.startedAt,
    });
    expect(refusedRepos(second.line)).toEqual([
      {
        repo: SLUG,
        refused: expect.stringContaining("injected defect"),
        readAt: first.receipt.startedAt,
      },
    ]);
    const waiting = await w.dispatch(["ask", "--waiting", "--json"], JIG);
    expectSpawnExit(waiting, 0);
    expect(JSON.parse(waiting.stdout).incomplete).toEqual([
      {
        repo: SLUG,
        refused: expect.stringContaining("injected defect"),
        readAt: first.receipt.startedAt,
      },
    ]);
    expect(second.line.ticks?.at(-1)?.refused).toEqual([SLUG]);

    const third = await run(w, entry, false, 0);
    expect(known(third.line)).toBeDefined();
    const after = third.line.repos.find((r) => r.path === w.repo);
    expect(after?.unobserved).toBeUndefined();
    expect(after?.refused).toBeNull();
    expect(after?.readAt).toBe(third.receipt.startedAt);
    expect(refusedRepos(third.line)).toEqual([]);
    const answered = await w.dispatch(["ask", "--waiting", "--json"], JIG);
    expectSpawnExit(answered, 0);
    expect(JSON.parse(answered.stdout).incomplete).toEqual([]);
  });
}
