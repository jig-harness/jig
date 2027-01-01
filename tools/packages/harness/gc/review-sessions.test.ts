/** Worktree collection of the base snapshots review sessions leave without cleanup. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  cleanupFixtures,
  expireSession,
  fixture,
  git,
  interruptSetup,
  legacySetup,
  setup,
  setupInRemovedCheckout,
} from "../review/review-fixture.ts";

const kind = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/kinds/worktrees.ts",
);

afterAll(cleanupFixtures);

test.skipIf(process.platform === "win32").each([
  {
    lease: "current",
    holder: "none",
    proof: "live",
    result: "refused",
    lock: "none",
  },
  {
    lease: "expired",
    holder: "session",
    proof: "live",
    result: "refused",
    lock: "none",
  },
  {
    lease: "expired",
    holder: "late",
    proof: "dead",
    result: "refused",
    lock: "none",
  },
  {
    lease: "expired",
    holder: "none",
    proof: "dead",
    result: "collected",
    lock: "none",
  },
  {
    lease: "expired",
    holder: "none",
    proof: "live",
    result: "refused",
    lock: "person",
  },
  {
    lease: "removed",
    holder: "none",
    proof: "dead",
    result: "collected",
    lock: "none",
  },
  {
    lease: "interrupted",
    holder: "none",
    proof: "dead",
    result: "collected",
    lock: "none",
  },
  ...["legacy owner", "legacy session"].map((lease) => ({
    lease,
    holder: "none",
    proof: "dead",
    result: "collected",
    lock: "none",
  })),
])("gc checks the review lease and session holders (%j)", (scenario) => {
  const root = fixture();
  const state =
    scenario.lease === "removed"
      ? setupInRemovedCheckout(root)
      : scenario.lease.startsWith("legacy")
        ? legacySetup(root, scenario.lease === "legacy owner")
        : setup(root, "kept.ts");
  if (scenario.lease === "interrupted") interruptSetup(state);
  else if (scenario.lease !== "current") expireSession(state);
  if (scenario.lock === "person")
    git(
      root,
      "worktree",
      "lock",
      "--reason",
      "hold for inspection",
      state.baseTree,
    );
  const bin = join(root, "bin");
  const marker = join(root, "holder-started");
  mkdirSync(bin);
  writeFakeProgram(
    join(bin, "lsof"),
    `#!/bin/sh
if [ "$5" = "${dirname(state.session)}" ] && { [ "${scenario.holder}" = session ] || [ -f "${marker}" ]; }; then
  printf 'p42\nf3\nn%s\n' "${state.files}"
  exit 0
fi
exit 1
`,
  );
  const program = `
import { existsSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { worktreesKind } from ${JSON.stringify(kind)};
const root = ${JSON.stringify(root)};
const base = ${JSON.stringify(state.baseTree)};
const session = ${JSON.stringify(state.session)};
const kind = worktreesKind(root, [], "base", 0, { remote: "origin", base: "main" });
const inventory = await kind.inventory();
if (!inventory.ok) throw new Error("inventory failed: " + JSON.stringify(inventory));
const resource = inventory.value.find((entry) => entry.id === base);
if (!resource) throw new Error("review base worktree was not inventoried");
const proof = await kind.prove(resource);
if (${scenario.holder === "late"}) writeFileSync(${JSON.stringify(marker)}, "");
const collected = await kind.collect(resource);
console.log(JSON.stringify({
  runtime: resource.details.runtime,
  proof,
  collected,
  baseExists: existsSync(base),
  sessionExists: existsSync(dirname(session)),
}));
`;
  const result = Bun.spawnSync(
    [process.execPath, "--no-env-file", "-e", program],
    {
      cwd: root,
      env: {
        ...process.env,
        PATH: [bin, process.env.PATH ?? ""].join(delimiter),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(result, 0);
  const outcome = JSON.parse(result.stdout.toString());
  const remains = scenario.result !== "collected";
  expect(outcome).toMatchObject({
    runtime: "review-base",
    proof: { state: scenario.proof },
    collected: { outcome: scenario.result },
    baseExists: remains,
    sessionExists: remains,
  });
  expect(git(root, "worktree", "list").includes(state.baseTree)).toBe(remains);
});
