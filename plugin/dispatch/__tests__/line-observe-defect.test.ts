/**
 * A defect that stops a repository's turn after it started reading but
 * before the plan built its needs leaves that repository's part of the line
 * as the tick before read it: its needs stay, the line says it is incomplete
 * with the time of the reading it keeps, and the next tick that reads it
 * whole replaces that part with its own reading. The line a tick writes
 * first holds no part of a repository whose report brought nothing: there
 * is no earlier part to keep, so its entry says the refusal and the line
 * holds none of the partial turn.
 */
import { afterEach, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { LineNeed, LineSnapshot } from "../lib/dashboard-contract.ts";
import { refusedRepos } from "../lib/line-unread.ts";
import { type LaunchRecord, recordExit } from "../lib/launches.ts";
import type { TickReceipt } from "../receipts.ts";
import { SLUG, type World, world } from "./fixtures.ts";
import {
  dispatchState,
  earlierRecord,
  machineFile,
} from "./launch-fixtures.ts";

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

/**
 * The world a defect test runs in: a machine that notifies, the stuck record
 * whose need a whole read raises, the entry whose tick throws the injected
 * defect, and that record's need on a line.
 */
function defectWorld(
  config: string,
  module: string,
  name: string,
): {
  w: World;
  record: LaunchRecord;
  entry: string;
  known: (line: LineSnapshot) => LineNeed | undefined;
} {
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
  return {
    w,
    record,
    entry: tickEntry(w, module, name),
    known: (line: LineSnapshot) =>
      line.needs.find((n) => n.stuckRecord === record.id),
  };
}

for (const [module, name, phase, config] of DEFECTS) {
  it(`keeps a repository's needs from the tick before when ${name} throws in the ${phase} phase before they are planned, names that reading, and lets the next whole read replace it`, async () => {
    const { w, record, entry, known } = defectWorld(config, module, name);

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

    // The recovery criterion: the third tick replaces the retained part with its own reading, not the retained data behind a cleared flag. End the record the retained need is about, so a whole read no longer raises it.
    recordExit(
      record.id,
      { at: "2026-10-30T21:00:00.000Z", code: 0, signal: null },
      dispatchState(w),
    );
    const third = await run(w, entry, false, 0);
    expect(known(third.line)).toBeUndefined();
    expect(third.line.sessions.filter((s) => s.repo === SLUG)).toEqual([]);
    const after = third.line.repos.find((r) => r.path === w.repo);
    expect(after?.unobserved).toBeUndefined();
    expect(after?.refused).toBeNull();
    expect(after?.readAt).toBe(third.receipt.startedAt);
    expect(refusedRepos(third.line)).toEqual([]);
    const answered = await w.dispatch(["ask", "--waiting", "--json"], JIG);
    expectSpawnExit(answered, 0);
    expect(JSON.parse(answered.stdout).incomplete).toEqual([]);
  });

  it(`leaves the line's first write holding no part of the repository when ${name} throws in the ${phase} phase before the plan is whole, and the next whole read fills it`, async () => {
    const { w, entry, known } = defectWorld(config, module, name);

    // The first tick that would write the line fails the repository's turn.
    const first = await run(w, entry, true, 1);
    expect(first.receipt.repos[0]?.defect?.phase).toBe(phase);
    expect(first.receipt.repos[0]?.section).not.toBeNull();
    expect(first.receipt.repos[0]?.planned).toBeUndefined();
    // The entry is asserted field by field: an asymmetric matcher inside
    // `toMatchObject` would overwrite the entry's own field with the matcher.
    const entryOf = first.line.repos.find((r) => r.path === w.repo);
    expect(entryOf?.unobserved).toBe(true);
    expect(entryOf?.refused).toContain("injected defect");
    // The line holds no part of the repository: no need, queue entry, session
    // or Ready card of the partial turn is published, and no reading is named.
    expect(known(first.line)).toBeUndefined();
    expect(first.line.needs.filter((n) => n.repo === SLUG)).toEqual([]);
    expect(first.line.queue.filter((q) => q.repo === SLUG)).toEqual([]);
    expect(first.line.sessions.filter((s) => s.repo === SLUG)).toEqual([]);
    expect((first.line.ready ?? []).filter((r) => r.repo === SLUG)).toEqual([]);
    expect(refusedRepos(first.line)).toEqual([
      {
        repo: SLUG,
        refused: expect.stringContaining("injected defect"),
        readAt: null,
      },
    ]);
    const waiting = await w.dispatch(["ask", "--waiting", "--json"], JIG);
    expectSpawnExit(waiting, 0);
    expect(JSON.parse(waiting.stdout).incomplete).toEqual([
      {
        repo: SLUG,
        refused: expect.stringContaining("injected defect"),
        readAt: null,
      },
    ]);

    // The next whole read publishes the repository's part.
    const second = await run(w, entry, false, 0);
    expect(known(second.line)).toBeDefined();
    const after = second.line.repos.find((r) => r.path === w.repo);
    expect(after?.unobserved).toBeUndefined();
    expect(after?.refused).toBeNull();
    expect(after?.readAt).toBe(second.receipt.startedAt);
    expect(refusedRepos(second.line)).toEqual([]);
  });
}
