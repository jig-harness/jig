/**
 * What the audit's configuration check says about `pull_requests.merge`: it
 * accepts the keys the hosted Hub and its publisher read, refuses the values
 * they refuse, and warns about the keys nothing reads. The Hub's own readers
 * are the oracle, so the check cannot drift from them.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { readReadiness } from "../../../../packages/hub/src/intake/github-readiness.ts";
import { protectedPaths } from "../../../../packages/hub/src/work/merge-controls.ts";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const schema = loadSchema();
const repos: string[] = [];
afterAll(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

/** The findings of an offline audit whose file sets `merge`, and its exit code. */
function audit(merge: unknown, exit: number) {
  const dir = scratchRepo({
    ".config/jig.yaml": JSON.stringify({ pull_requests: { merge } }),
  });
  repos.push(dir);
  const run = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    dir,
    cleanEnv(),
  );
  expectSpawnExit(
    { exitCode: run.code, stdout: run.out, stderr: run.err },
    exit,
    "config-fit",
  );
  const report = JSON.parse(run.out) as {
    findings: { id: string; severity: string; message: string }[];
  };
  return report.findings.filter((f) => f.id.includes("pull_requests"));
}

/** The dashboard merge policy the Hub reads from a base branch's file. */
const hubPolicy = (merge: unknown) =>
  readReadiness(
    {},
    {
      __typename: "Blob",
      oid: "c".repeat(40),
      text: JSON.stringify({ pull_requests: { merge } }),
      isTruncated: false,
    },
  ).policy?.dashboardMerge;

/** Whether the Hub can tell protected paths with these globs. */
function hubAccepts(globs: readonly string[]): boolean {
  const policy = hubPolicy({ protected_paths: globs });
  return (
    policy !== undefined &&
    protectedPaths({ ...policy, paths: ["src/a.ts"], regularPaths: [] }) !==
      undefined
  );
}

const UNREAD = {
  mode: "shadow",
  identity: { app_id: 123, installation_id: 456 },
  classes: [
    {
      name: "small-fixes",
      max_size: "small",
      max_changed_lines: 50,
      required_checks: ["verify"],
      reviewer_check: "review",
    },
  ],
};

describe("config-fit: pull_requests.merge keys", () => {
  test("says nothing about the keys the Hub and its publisher read", () => {
    expect(
      audit(
        {
          check: "none",
          method: "squash",
          protected_paths: ["src/**", "!src/**/*.md"],
          when_ready: true,
        },
        0,
      ),
    ).toEqual([]);
  });

  test("warns about each key nothing reads", () => {
    const found = audit({ when_ready: true, ...UNREAD }, 0);
    expect(found.map((f) => [f.id, f.severity])).toEqual([
      ["no-effect:pull_requests.merge.mode", "warning"],
      ["no-effect:pull_requests.merge.identity.app_id", "warning"],
      ["no-effect:pull_requests.merge.identity.installation_id", "warning"],
      ["no-effect:pull_requests.merge.classes", "warning"],
    ]);
    for (const { message } of found) expect(message).toContain("v0.442.6");
  });

  test("warns about the one unread key that is set, alone", () => {
    expect(audit({ identity: { app_id: 123 } }, 0).map((f) => f.id)).toEqual([
      "no-effect:pull_requests.merge.identity.app_id",
    ]);
  });

  test("the schema names a reader for exactly the keys that have one", () => {
    expect(
      Object.fromEntries(
        schema.fields
          .filter((f) => f.path.startsWith("pull_requests.merge."))
          .map((f) => [f.path.slice("pull_requests.merge.".length), f.read_by]),
      ),
    ).toEqual({
      check: ["hub"],
      method: ["dispatch"],
      protected_paths: ["hub"],
      when_ready: ["hub"],
      mode: [],
      "identity.app_id": [],
      "identity.installation_id": [],
      classes: [],
    });
  });

  test("the schema's defaults are what the Hub reads from a file without the keys", () => {
    const byDefault = (key: string) =>
      schema.fields.find((f) => f.path === `pull_requests.merge.${key}`)
        ?.default;
    const read = hubPolicy({});
    expect(read?.whenReady).toBe(byDefault("when_ready") as boolean);
    expect(read?.checkRequired).toBe(byDefault("check") === "always");
  });

  test("refuses the nulls that take the policy or the method away", () => {
    for (const merge of [null, { protected_paths: null }, { method: null }]) {
      const path =
        merge === null
          ? "pull_requests.merge"
          : `pull_requests.merge.${Object.keys(merge)[0]}`;
      expect(audit(merge, 1).map((f) => [f.id, f.severity])).toEqual([
        [`null:${path}`, "error"],
      ]);
    }
    expect(hubPolicy(null)).toBeUndefined();
    expect(hubPolicy({ protected_paths: null })).toBeUndefined();
    // A file without the section is no finding, and the Hub keeps its defaults.
    expect(checkConfig({ pull_requests: {} }, schema)).toEqual([]);
    expect(hubPolicy(undefined)).toBeDefined();
  });
});

describe("config-fit: pull_requests.merge.protected_paths", () => {
  const ID = "rule:pull_requests.merge.protected_paths";
  const many = (count: number) =>
    Array.from({ length: count }, (_, i) => `src/${i}/**`);

  test("accepts 200 globs and refuses 201, as the Hub does", () => {
    expect(audit({ protected_paths: many(200) }, 0)).toEqual([]);
    expect(hubAccepts(many(200))).toBe(true);
    const found = audit({ protected_paths: many(201) }, 1);
    expect(found.map((f) => [f.id, f.severity])).toEqual([[ID, "error"]]);
    expect(found[0]?.message).toContain("201");
    expect(hubAccepts(many(201))).toBe(false);
  });

  test("names each entry the Hub cannot use, and only those", () => {
    const globs = ["src/**", "src/[", "!docs/**", "!!lib/**", "{a,b", "[z-a]"];
    const found = audit({ protected_paths: globs }, 1);
    expect(found.map((f) => f.id)).toEqual([ID, ID, ID, ID]);
    const refused = globs.flatMap((glob, i) =>
      hubAccepts([glob]) ? [] : [`pull_requests.merge.protected_paths[${i}]`],
    );
    expect(found.map((f) => f.message.split(" ")[0] ?? "")).toEqual(refused);
  });
});
