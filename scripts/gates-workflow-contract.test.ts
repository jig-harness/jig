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

test("the gates workflow runs on pushes to main and to the program branch hub-1.0, and only gates", () => {
  expect(workflowOn("gates.yml").push).toEqual({
    branches: ["main", "hub-1.0"],
  });
  expect(workflowOn("gates.yml").push).toEqual(PR_TRIGGERS.push);
});

test("release, channels and website start for main alone, so a gates run on hub-1.0 releases and deploys nothing", () => {
  // The tag jobs react to a finished gates run; its head branch filter is what
  // keeps a hub-1.0 run from planning a tag.
  const release = workflowOn("release.yml");
  expect(release.push).toEqual({ branches: ["main"] });
  expect(release.workflow_run).toMatchObject({
    workflows: ["gates"],
    branches: ["main"],
  });
  expect(workflowOn("website.yml").push).toEqual({ branches: ["main"] });
  expect(Object.keys(workflowOn("channels.yml")).sort()).toEqual([
    "workflow_call",
    "workflow_dispatch",
  ]);
});
