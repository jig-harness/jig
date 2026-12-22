/** Worktree collection of the base snapshots review sessions leave without cleanup. */
import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  cleanupFixtures,
  fixture,
  git,
  setup,
} from "../review/review-fixture.ts";

const kind = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/kinds/worktrees.ts",
);

afterAll(cleanupFixtures);

test.skipIf(process.platform === "win32")(
  "gc collects a review session's base worktree without the worktree idle guard and removes its session directory",
  () => {
    const root = fixture();
    const state = setup(root, "kept.ts");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFakeProgram(join(bin, "lsof"), "#!/bin/sh\nexit 1\n");
    const program = `
import { existsSync } from "node:fs";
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
    expect(outcome).toMatchObject({
      runtime: "review-base",
      proof: {
        state: "dead",
        reason: expect.stringContaining("review session's base worktree"),
      },
      collected: {
        outcome: "collected",
        reason: expect.stringContaining("review session's base worktree"),
      },
      baseExists: false,
      sessionExists: false,
    });
    expect(git(root, "worktree", "list")).not.toContain(state.baseTree);
  },
);
