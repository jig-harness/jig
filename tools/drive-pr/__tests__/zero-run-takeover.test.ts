/**
 * The final CI wait's zero-run check stops at a lock takeover: the read of
 * the base branch's labels setting under way ends with it, and the drive that
 * lost its lock parks nothing. The check runs in a subprocess whose `gh`
 * answers a head with no runs and then hangs on one read of the setting.
 */
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { runWithFakeGh } from "../../../lib/test-helpers/run-with-fake-gh.ts";
import { gitIdentityEnv } from "../../../plugin/shared/git-env.ts";
import { copyEmptyRepo } from "../../../plugin/shared/__tests__/scratch-repo-templates.ts";

const DRIVER = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib/driver",
);
const HEAD = "a".repeat(40);

const gh = (hangOn: string) => `#!/usr/bin/env bun
const { appendFileSync, writeFileSync } = require("node:fs");
const line = process.argv.slice(2).join(" ");
appendFileSync("calls.log", line + "\\n");
const say = (value) => console.log(JSON.stringify(value));
if (line.includes(${JSON.stringify(hangOn)})) {
  writeFileSync("hanging", "");
  await Bun.sleep(20_000);
}
if (line.startsWith("repo view")) say({ nameWithOwner: "acme/app", defaultBranchRef: { name: "main" } });
else if (line.startsWith("pr view")) say({ state: "OPEN", headRefOid: "${HEAD}", labels: [], author: { login: "octo" } });
else if (line.includes("/check-runs")) say([{ total_count: 0, check_runs: [] }]);
else if (line.includes("/actions/runs")) say([{ total_count: 0, workflow_runs: [] }]);
else if (line.includes("/status")) say([{ state: "pending", total_count: 0, statuses: [] }]);
else if (line.includes("/pulls/7")) say({ number: 7, base: { ref: "main" } });
else if (line.includes("/git/ref/heads/main")) say({ object: { sha: "${HEAD}" } });
else if (line.includes("/contents/")) say({ encoding: "base64", content: "" });
else { console.error("unexpected gh " + line); process.exit(1); }
`;

test.each([
  "repo view",
  "/pulls/7",
  "/git/ref/heads/main",
  "/contents/.config/jig.yaml",
])(
  "a takeover ends the zero-run check while gh hangs on %s",
  async (read) => {
    const dir = mkdtempSync(join(tmpdir(), "jig-zero-run-takeover-"));
    try {
      copyEmptyRepo(dir, gitIdentityEnv());
      const result = await runWithFakeGh({
        dir,
        unset: ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_REPO"],
        gh: gh(read),
        code: `import { existsSync } from "node:fs";
Object.assign(process.env, {
  JIG_GH_CACHE: "off",
  JIG_FORGE_BUDGET: "off",
  JIG_GITHUB_TRANSPORT: "gh",
  JIG__ci__required_checks: '["tests"]',
  DRIVE_PR_STATE_DIR: process.cwd() + "/state",
  DRIVE_PR_MISSING_RUN_GRACE_MS: "0",
});
const { zeroRunWitness } = await import(${JSON.stringify(join(DRIVER, "zero-run-witness.ts"))});
const { noteTakeover } = await import(${JSON.stringify(join(DRIVER, "lifecycle.ts"))});
let takenOverAt = 0;
const poll = setInterval(() => {
  if (!existsSync("hanging")) return;
  clearInterval(poll);
  takenOverAt = performance.now();
  noteTakeover({ what: "test" });
}, 20);
const answer = await zeroRunWitness("7", "${HEAD}", 0, []);
clearInterval(poll);
console.log(JSON.stringify({ answer, hung: takenOverAt > 0, prompt: performance.now() - takenOverAt < 10_000 }));
process.exit(0);`,
      });
      expectSpawnExit(result, 0);
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual(
        {
          answer: "none",
          hung: true,
          prompt: true,
        },
      );
      // Nothing is sent after the read the takeover ended.
      expect(
        readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").at(-1),
      ).toContain(read);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test("a takeover while the zero-run park is being written stops the write", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-zero-run-takeover-"));
  try {
    copyEmptyRepo(dir, gitIdentityEnv());
    const result = await runWithFakeGh({
      dir,
      unset: ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_REPO"],
      // Nothing hangs: every read answers, so the check reaches the park.
      gh: gh("no read hangs"),
      code: `import { existsSync } from "node:fs";
Object.assign(process.env, {
  JIG_GH_CACHE: "off",
  JIG_FORGE_BUDGET: "off",
  JIG_GITHUB_TRANSPORT: "gh",
  JIG__ci__required_checks: '["tests"]',
  DRIVE_PR_STATE_DIR: process.cwd() + "/state",
  DRIVE_PR_MISSING_RUN_GRACE_MS: "0",
  // The park's write holds the state's lock open, its signal file written first.
  DRIVE_PR_UPDATE_TEST_DELAY: "1",
  DRIVE_PR_UPDATE_TEST_SIGNAL: process.cwd() + "/writing",
});
const { zeroRunWitness } = await import(${JSON.stringify(join(DRIVER, "zero-run-witness.ts"))});
const { noteTakeover } = await import(${JSON.stringify(join(DRIVER, "lifecycle.ts"))});
const { openStore } = await import(${JSON.stringify(join(DRIVER, "../state/store.ts"))});
let takenOver = false;
const poll = setInterval(() => {
  if (!existsSync("writing")) return;
  clearInterval(poll);
  takenOver = true;
  noteTakeover({ what: "test" });
}, 20);
const answer = await zeroRunWitness("7", "${HEAD}", 0, []);
clearInterval(poll);
const parked = (await openStore("7")).read().state.parked.map((p) => p.key);
console.log(JSON.stringify({ answer, takenOver, parked }));
process.exit(0);`,
    });
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual({
      answer: "none",
      takenOver: true,
      parked: [],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test.each([
  "renewal error",
  "successor already holds",
  "takeover at write",
  "takeover before clearing a skipped-run park",
])(
  "the zero-run park checks lock ownership at commit: %s",
  async (scenario) => {
    const dir = mkdtempSync(join(tmpdir(), "jig-zero-run-takeover-"));
    try {
      copyEmptyRepo(dir, gitIdentityEnv());
      const result = await runWithFakeGh({
        dir,
        unset: ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "GH_REPO"],
        gh: gh("no read hangs"),
        code: `import { Database } from "bun:sqlite";
Object.assign(process.env, {
  JIG_GH_CACHE: "off",
  JIG_FORGE_BUDGET: "off",
  JIG_GITHUB_TRANSPORT: "gh",
  JIG__ci__required_checks: '["tests"]',
  DRIVE_PR_STATE_DIR: process.cwd() + "/state",
  DRIVE_PR_MISSING_RUN_GRACE_MS: "0",
});
const { zeroRunWitness } = await import(${JSON.stringify(join(DRIVER, "zero-run-witness.ts"))});
const { acquire, prLockName } = await import(${JSON.stringify(join(DRIVER, "locks.ts"))});
const { driveDb } = await import(${JSON.stringify(join(DRIVER, "../state/db.ts"))});
const { openStore } = await import(${JSON.stringify(join(DRIVER, "../state/store.ts"))});
const { parkFinding } = await import(${JSON.stringify(join(DRIVER, "../state/park-finding.ts"))});
const { SKIPPED_RUN_PARK_KEY, skippedRunDecision } = await import(${JSON.stringify(join(DRIVER, "../skipped-required-run.ts"))});
const store = await openStore("7");
const lock = { stateDir: store.stateDir, name: prLockName("7"), what: "PR" };
acquire(lock, "7");
const { db, path, clone } = driveDb(store.stateDir);
using rival = new Database(path);
rival.run("PRAGMA busy_timeout = 0");
const takeOver = () => rival.run(
  "UPDATE locks SET token = 'successor' WHERE clone = ? AND name = ? AND token = ?",
  [clone, lock.name, lock.nonce],
).changes === 1;
const scenario = ${JSON.stringify(scenario)};
const existingPark = scenario === "takeover before clearing a skipped-run park";
if (existingPark) {
  await parkFinding("7", SKIPPED_RUN_PARK_KEY, skippedRunDecision("${HEAD}", ["tests"]));
  await store.update((state) => ({
    ...state,
    ciHold: {
      phase: "released", source: "drive", head: "${HEAD}", actor: "octo",
      eventId: "released", createdAt: "2026-09-10T09:59:00Z", checkRunWatermark: 1,
    },
  }));
}
let takeover = "not attempted";
if (scenario === "renewal error") {
  db.run(\`CREATE TRIGGER reject_renewal BEFORE UPDATE OF renewed_at ON locks
    WHEN OLD.name = 'pr-drive-7' BEGIN SELECT RAISE(ABORT, 'renewal failed'); END\`);
} else if (scenario === "successor already holds" || existingPark) {
  takeover = takeOver() ? "replaced" : "missing";
} else {
  const run = db.run.bind(db);
  db.run = (sql, ...args) => {
    if (sql.startsWith("INSERT INTO drive_state")) {
      try {
        takeover = takeOver() ? "replaced" : "missing";
      } catch (error) {
        if (error.code !== "SQLITE_BUSY") throw error;
        takeover = "busy";
      }
    }
    return run(sql, ...args);
  };
}
const answer = await zeroRunWitness("7", "${HEAD}", 0, [lock]);
const parked = store.read().state.parked.map((park) => park.key);
console.log(JSON.stringify({ answer, takeover, parked }));`,
      });
      expectSpawnExit(result, 0);
      expect(JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "")).toEqual(
        scenario === "takeover at write"
          ? {
              answer: "parked",
              takeover: "busy",
              parked: ["missing-required-run"],
            }
          : {
              answer: "none",
              takeover:
                scenario === "renewal error" ? "not attempted" : "replaced",
              parked:
                scenario === "takeover before clearing a skipped-run park"
                  ? ["skipped-required-run"]
                  : [],
            },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
