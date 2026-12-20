/**
 * The audit reads brief profiles from this machine's base file only: a local
 * override that sets worker roles is reported as unchecked.
 */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const UNCHECKED = "fact:worker-profile-override-unchecked";

function factIds(home: string): string[] {
  const repo = scratchRepo({
    ".config/jig.yaml": 'review:\n  bots: ["a[bot]"]\n',
  });
  dirs.push(repo);
  const run = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    repo,
    cleanEnv({ JIG_HOME: home }),
  );
  return (
    JSON.parse(run.out) as { findings: { id: string; message: string }[] }
  ).findings
    .filter((f) => f.id === UNCHECKED)
    .map((f) => f.message);
}

test("a local override that sets worker roles is reported as unchecked", () => {
  const home = mkdtempSync(join(tmpdir(), "jig-home-"));
  dirs.push(home);
  expect(factIds(home)).toEqual([]);
  writeFileSync(
    join(home, "dispatch.local.yaml"),
    "workers:\n  roles:\n    review:\n      brief_profile: /nowhere.md\n",
  );
  const [message] = factIds(home);
  expect(message).toContain("brief profiles in the base file only");
});
