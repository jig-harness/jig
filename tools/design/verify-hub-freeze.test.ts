import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import * as reference from "./hub-page-admission.ts";
import { checkFreezeInputs } from "./hub-freeze-checks.ts";
import {
  INPUT_SET,
  type InputSet,
  PAGE_CASES,
  readInputSet,
  refreshed,
  staleFields,
} from "./hub-freeze-inputs.ts";
import {
  loadPageCases,
  type Model,
  type PageCases,
  runPageCases,
} from "./hub-page-cases.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const HUB_DIRS = ["hub-protocol", "hub-storage", "hub-parity"];
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A temp tree holding copies of the hub design inputs only. */
function inputsCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-freeze-"));
  temps.push(dir);
  for (const name of HUB_DIRS)
    cpSync(join(ROOT, "design", name), join(dir, "design", name), {
      recursive: true,
    });
  return dir;
}

/** A whole tree: hub inputs copied, everything else linked to this checkout. */
function fullCopy(): string {
  const dir = inputsCopy();
  for (const entry of readdirSync(ROOT))
    if (entry !== "design" && entry !== ".git")
      symlinkSync(join(ROOT, entry), join(dir, entry));
  mkdirSync(join(dir, "design"), { recursive: true });
  for (const entry of readdirSync(join(ROOT, "design")))
    if (!HUB_DIRS.includes(entry))
      symlinkSync(join(ROOT, "design", entry), join(dir, "design", entry));
  return dir;
}

function edit(root: string, path: string, change: (text: string) => string) {
  const full = join(root, path);
  const before = readFileSync(full, "utf8");
  const after = change(before);
  expect(after).not.toBe(before);
  writeFileSync(full, after);
}

function editJson<T>(root: string, path: string, change: (value: T) => void) {
  const full = join(root, path);
  const value = JSON.parse(readFileSync(full, "utf8")) as T;
  change(value);
  writeFileSync(full, JSON.stringify(value));
}

/** Rewrite the input set so only the deliberate change is left to fail. */
function regenerate(root: string): void {
  const set = refreshed(root, readInputSet(root));
  writeFileSync(join(root, INPUT_SET), JSON.stringify(set));
}

const problems = (root: string) => checkFreezeInputs(root, readInputSet(root));

describe("freeze gate command", () => {
  test("passes on this tree", () => {
    const run = Bun.spawnSync(
      [process.execPath, "tools/design/verify-hub-freeze.ts"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 0);
    expect(run.stdout.toString()).toContain("hub contract freeze: OK");
  });

  test("blocks a copy that admits a skipped page, listing the failure", () => {
    const root = fullCopy();
    editJson<PageCases>(root, PAGE_CASES, (cases) => {
      const skipped = cases.launchCases.find((c) => c.id === "page-skipped");
      if (skipped)
        skipped.expect = { reserve: "admitted", consume: "admitted" };
    });
    regenerate(root);
    const run = Bun.spawnSync(
      [process.execPath, "tools/design/verify-hub-freeze.ts", "--root", root],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    const err = run.stderr.toString();
    expect(err).toContain(
      "FAIL: page regression page-skipped: reserve decided effect-forbidden, expected admitted",
    );
    expect(err).toContain("hub contract freeze: BLOCKED");
  });
});

describe("freeze inputs", () => {
  test("an untouched copy passes", () => {
    expect(problems(inputsCopy())).toEqual([]);
  });

  test.each<[string, (root: string) => void, RegExp]>([
    [
      "a required fact loses its location",
      (root) =>
        edit(root, "design/hub-storage/fact-matrix.md", (t) =>
          t.replace(
            "`attempt.granted_ms`, `effect.consumed_ms` | **Local.**",
            "None | **Deferred.**",
          ),
        ),
      /Grant, launch and wait times: required from the first deployment but Deferred/,
    ],
    [
      "a Stored fact names no storage column",
      (root) =>
        edit(root, "design/hub-storage/fact-matrix.md", (t) =>
          t.replace(
            "`host.schema.json#workResultTerminalPayload.learningSignals[].category`, `learning_signal.category`, `learning_signal.signal_id`",
            "`host.schema.json#workResultTerminalPayload.learningSignals[].category`",
          ),
        ),
      /Learning signals: Stored needs a wire path and a storage column/,
    ],
    [
      "a Deferred row has no explicit deferral",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.deferrals = set.deferrals.slice(1);
        }),
      /Per-area features at merge: Deferred without an explicit deferral/,
    ],
    [
      "a family is named but not registered",
      (root) =>
        edit(root, "design/hub-storage/operations.md", (t) =>
          t.replace(
            "The registry controls scope.",
            "Keep audits in the `audit` family. The registry controls scope.",
          ),
        ),
      /event_record family audit: not registered/,
    ],
    [
      "the reserve target loses the page binding",
      (root) =>
        editJson<{ $defs: { launchTarget: { properties: object } } }>(
          root,
          "design/hub-protocol/schemas/effects.schema.json",
          (doc) => {
            const { reviewAssignment, ...rest } = doc.$defs.launchTarget
              .properties as Record<string, unknown>;
            expect(reviewAssignment).toBeDefined();
            doc.$defs.launchTarget.properties = rest;
          },
        ),
      /page handoff: launchTarget does not carry reviewAssignment/,
    ],
    [
      "a deferred handoff has no fixture proving the path closed",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.pageHandoff = "deferred";
        }),
      /page handoff deferred: no rejected fixture proves a paged launch is refused/,
    ],
    [
      "a required workflow is missing",
      (root) =>
        editJson<{ workflows: { id: string }[] }>(
          root,
          "design/hub-parity/workflows.json",
          (record) => {
            record.workflows = record.workflows.filter(
              (w) => w.id !== "skill:drive-pr",
            );
          },
        ),
      /required workflow skill:drive-pr: missing from workflows.json/,
    ],
    [
      "a conflict is open",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.conflicts.push({
            id: "unsettled",
            status: "open",
            subject: "a contract question",
            resolution: "",
          });
        }),
      /conflict unsettled: open/,
    ],
  ])("blocks when %s", (_, change, message) => {
    const root = inputsCopy();
    change(root);
    regenerate(root);
    expect(problems(root).join("\n")).toMatch(message);
  });

  test("blocks an input edited without regenerating the set", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/authority.sql", (t) => `${t}\n`);
    expect(problems(root)).toEqual([
      "input design/hub-storage/authority.sql: digest changed; run --write",
    ]);
  });

  test("--check fails only on stale derived fields and names the command", () => {
    const root = inputsCopy();
    const check = () =>
      Bun.spawnSync(
        [
          process.execPath,
          "tools/design/verify-hub-freeze.ts",
          "--check",
          "--root",
          root,
        ],
        { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
      );
    expectSpawnExit(check(), 0);
    edit(root, "design/hub-parity/workflows.json", (t) => `${t}\n`);
    expectSpawnExit(check(), 0);
    edit(root, "design/hub-protocol/catalog.md", (t) => `${t}\n`);
    const stale = check();
    expectSpawnExit(stale, 1);
    expect(stale.stderr.toString()).toContain(
      "stale: input design/hub-protocol/catalog.md: digest changed",
    );
  });

  test("regenerating bumps the version only when an input changes", () => {
    const root = inputsCopy();
    const set = readInputSet(root);
    expect(refreshed(root, set).version).toBe(set.version);
    edit(root, "design/hub-storage/authority.sql", (t) => `${t}\n`);
    const next = refreshed(root, set);
    expect(next.version).toBe(set.version + 1);
    expect(staleFields(root, next)).toEqual([]);
  });
});

describe("review page admission regressions", () => {
  const cases = loadPageCases(join(ROOT, PAGE_CASES));

  test("the reference model decides every case as recorded", () => {
    expect(runPageCases(cases)).toEqual([]);
  });

  const unsafe: [string, Partial<Model>, RegExp][] = [
    [
      "consume that trusts the reservation",
      {
        consume: (state, id) =>
          state.launches.find((l) => l.reservationId === id)?.status ===
          "reserved"
            ? "admitted"
            : "effect-forbidden",
      },
      /page-replayed: consume decided admitted[\s\S]*inventory-expired-before-consume: consume decided admitted/,
    ],
    [
      "reserve that admits a continuation alone",
      {
        reserve: (state, id, target) =>
          target.reviewAssignment
            ? reference.reserve(state, id, target)
            : "admitted",
      },
      /continuation-alone: reserve decided admitted/,
    ],
    [
      "settlement that records a result on a non-zero exit",
      {
        settle: (state, id, settlement) =>
          settlement.kind === "launch-exited" && settlement.exitCode !== 0
            ? "recorded"
            : reference.settle(state, id, settlement),
      },
      /settle-result-nonzero-exit: settlement decided recorded/,
    ],
    [
      "proposal admitted with a coverage gap",
      { propose: () => "admitted" },
      /proposal-coverage-gap: proposal decided admitted/,
    ],
  ];

  test.each(unsafe)("an unsafe model fails: %s", (_, override, message) => {
    const found = runPageCases(cases, { ...reference, ...override });
    expect(found.join("\n")).toMatch(message);
  });
});
