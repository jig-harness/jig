import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "../lib/vendor/js-yaml.mjs";
import {
  nightlyEnvAllowed,
  nightlyMatrixPlatforms,
  PR_TRIGGERS,
} from "./gates-workflow-contract.ts";

const workflowOn = (name: string): Record<string, unknown> => {
  const text = readFileSync(
    join(import.meta.dir, "..", ".github/workflows", name),
    "utf8",
  );
  return (load(text) as { on: Record<string, unknown> }).on;
};

const RESULTS = `\${{ runner.temp }}/nightly-results`;
const AUDIT_RESULTS = `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('{0}/selection-audit-results', runner.temp) || '' }}`;
const DRIVE_PR_PRODUCER = `drive-pr suite (linux, \${{ matrix.shard }}/4)`;
const GATE_SET_PRODUCER = `gates (linux, \${{ matrix.part }}\${{ matrix.shard && format(' {0}', matrix.shard) || '' }})`;

test("a suite's job and step may set only the nightly's baseline variables, naming the checked baseline", () => {
  expect(nightlyEnvAllowed(undefined, "job", true)).toBe(true);
  expect(
    nightlyEnvAllowed({ JIG_NIGHTLY_JOB: "website (macos)" }, "job", true),
  ).toBe(true);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x", CI: "false" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml" }, "job"],
    [{ JIG_NIGHTLY_BASELINE: "everything-known.yaml" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: RESULTS, BUN_OPTIONS: "--bail" }, "step"],
    [{ JIG_NIGHTLY_RESULTS: 1 }, "step"],
    ["JIG_NIGHTLY_JOB=x", "job"],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, true)).toBe(false);
});

test("a contract that is not the nightly's takes no nightly variable", () => {
  expect(nightlyEnvAllowed(undefined, "step", false)).toBe(true);
  for (const [env, scope] of [
    [{ JIG_NIGHTLY_JOB: "x" }, "job"],
    [
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("a non-nightly step may set only the main-push audit results variable, exactly", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      false,
    ),
  ).toBe(true);
  for (const [env, scope] of [
    [{ JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS }, "job"],
    [{ JIG_SELECTION_AUDIT_RESULTS: "results" }, "step"],
    [{ JIG_SELECTION_AUDIT_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS:
          "github.event_name == 'push' && github.ref == 'refs/heads/main'",
      },
      "step",
    ],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: `\${{ github.event_name == 'push' && github.ref == 'refs/heads/main' && format('{0}/selection-audit-results', runner.temp) }}`,
      },
      "step",
    ],
    [{ JIG_NIGHTLY_RESULTS: RESULTS }, "step"],
    [
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_NIGHTLY_RESULTS: RESULTS,
      },
      "step",
    ],
  ] as const)
    expect(nightlyEnvAllowed(env, scope, false)).toBe(false);
});

test("a non-nightly step may attribute audit records only to its own job leg name", () => {
  expect(
    nightlyEnvAllowed(
      {
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
        JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER,
      },
      "step",
      false,
    ),
  ).toBe(true);
  for (const producer of [
    GATE_SET_PRODUCER,
    "dashboard browser suite (linux)",
    "formal proofs (linux)",
    "packages (linux)",
  ] as const)
    expect(
      nightlyEnvAllowed(
        { JIG_SELECTION_AUDIT_PRODUCER: producer },
        "step",
        false,
      ),
    ).toBe(true);
  for (const value of [
    "gate-set",
    "gates (linux, checks)",
    "gates (linux, tests, 1)",
    "drive-pr suite (linux, 1/4)",
    `drive-pr suite (linux, \${{ matrix.shard }}/3)`,
    "",
    1,
  ] as const)
    expect(
      nightlyEnvAllowed({ JIG_SELECTION_AUDIT_PRODUCER: value }, "step", false),
    ).toBe(false);
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_PRODUCER: DRIVE_PR_PRODUCER },
      "job",
      false,
    ),
  ).toBe(false);
});

test("a nightly step does not accept the main-push audit results expression", () => {
  expect(
    nightlyEnvAllowed(
      { JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS },
      "step",
      true,
    ),
  ).toBe(false);
  expect(
    nightlyEnvAllowed(
      {
        JIG_NIGHTLY_BASELINE: ".config/nightly-baseline.yaml",
        JIG_NIGHTLY_RESULTS: RESULTS,
        JIG_SELECTION_AUDIT_RESULTS: AUDIT_RESULTS,
      },
      "step",
      true,
    ),
  ).toBe(false);
});

test("a nightly matrix job names each platform with its matching runner and no other key", () => {
  const job = (include: unknown) => ({ strategy: { matrix: { include } } });
  expect(
    nightlyMatrixPlatforms(
      job([
        { os: "windows", runner: "windows-latest" },
        { os: "macos", runner: "macos-latest" },
      ]),
    ),
  ).toEqual(["macos", "windows"]);
  expect(
    nightlyMatrixPlatforms(job([{ os: "macos", runner: "macos-latest" }])),
  ).toEqual(["macos"]);
  for (const include of [
    undefined,
    "macos",
    [null],
    [{ os: "macos" }],
    [{ os: "macos", runner: "windows-latest" }],
    [{ os: "macos", runner: "macos-latest", extra: true }],
    [{ os: 1, runner: "1-latest" }],
    [{ os: "macos", runner: "macos-latest" }, null],
    [
      { os: "macos", runner: "macos-latest" },
      { os: "windows", runner: "windows-latest" },
      { os: "macos" },
    ],
  ])
    expect(nightlyMatrixPlatforms(job(include))).toEqual([]);
});

test("the gates workflow's push trigger is the contract's: main and the program branch hub-1.0", () => {
  expect(workflowOn("gates.yml").push).toEqual(PR_TRIGGERS.push);
});

test("release, channels and website start for main alone, so a gates run on hub-1.0 releases and deploys nothing", () => {
  // The tag jobs react to a finished gates run; its head branch filter is what
  // keeps a hub-1.0 run from planning a tag.
  const release = workflowOn("release.yml");
  expect(release.push).toEqual({ branches: ["main"] });
  expect(release.workflow_run).toEqual({
    workflows: ["gates"],
    types: ["completed"],
    branches: ["main"],
  });
  expect(workflowOn("website.yml").push).toEqual({ branches: ["main"] });
  expect(Object.keys(workflowOn("channels.yml")).sort()).toEqual([
    "workflow_call",
    "workflow_dispatch",
  ]);
});
