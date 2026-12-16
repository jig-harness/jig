/**
 * A defect in what the line's evidence reads or computes costs the line its
 * new evidence and nothing else: the tick writes its line and its needs, keeps
 * what the line before held of the evidence, and says so on its receipt.
 */
import { afterEach, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  openPr,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import { machineFile } from "./launch-fixtures.ts";

const DISPATCH = resolve(import.meta.dir, "..");
const HEAD = "feature/7-parked";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** A tick whose `name` in `module` throws when `JIG_TEST_DEFECT` is set. */
function tickEntry(w: World, module: string, name: string): string {
  const entry = join(w.root, "evidence-defect.ts");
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
if (!read.ok || read.value === null) throw new Error("no machine file");
const result = await runTick({ repos: process.argv.slice(2), machine: read.value });
if ("held" in result) process.exit(3);
const line = readLine();
if (!line.ok || line.value === null) throw new Error("no line");
console.log(JSON.stringify({ receipt: result.receipt, line: line.value }));
process.exit(result.receipt.exitStatus);
`,
  );
  return entry;
}

/** A repository whose PR #7 is parked on one question, on a machine that notifies. */
function parkedWorld(): World {
  const w = world();
  current = w;
  w.setConfig("dispatch: {}\n");
  machineFile(w, [], {}, ["notify"]);
  w.setPrs("open", [openPr(7, HEAD)]);
  w.setComments(7, [
    ledgerComment(
      701,
      stoppedLedger(7, 8, {
        parked: [
          {
            key: "F1",
            kind: "finding",
            reason: "Choose a retry budget",
            round: 2,
            at: "2026-10-30T21:00:00.000Z",
            class: "design-choice",
            record: "Choose a retry budget",
          },
        ],
      }),
    ),
  ]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  return w;
}

const STEPS = [
  // What the observe phase hands on, caught on the repository's own report.
  ["repo-evidence", "repoEvidence"],
  // The computation as the line is written, caught on the tick's receipt.
  ["question-record", "questionRecords"],
] as const;

for (const [module, name] of STEPS)
  it(`writes the line and reports it when ${name} throws`, async () => {
    const w = parkedWorld();
    const entry = tickEntry(w, module, name);
    const run = async (defect: boolean) => {
      const r = await w.dispatch(
        [w.repo],
        entry,
        defect ? { JIG_TEST_DEFECT: "1" } : {},
      );
      expectSpawnExit(r, defect ? 1 : 0);
      return JSON.parse(r.stdout) as {
        receipt: TickReceipt;
        line: LineSnapshot;
      };
    };
    const asked = (line: LineSnapshot) =>
      line.needs.find((n) => n.cause === "parked")?.decisions[0];
    const first = await run(false);
    expect(asked(first.line)?.questionRecord?.id).toStartWith("question-");
    expect(first.line.work).toHaveLength(1);

    const { receipt, line } = await run(true);
    expect(receipt.lineFailed).toBeUndefined();
    const defect = receipt.defect ?? receipt.repos[0]?.stageDefects?.[0];
    expect(defect?.reason).toContain("injected defect");
    expect(line.runId).toBe(receipt.runId);
    expect(asked(line)).toEqual(asked(first.line) as never);
    expect(line.work).toEqual(first.line.work);
  });
