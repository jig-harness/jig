import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  claimRecord,
  removeRecord,
  writeRecord,
  type LaunchRecord,
} from "../../../dispatch/lib/launches.ts";
import { notedPickupClaim } from "../../../dispatch/lib/pickup-claim.ts";
import { unnotedClaimReason } from "../../../shared/pickup-refusal.ts";
import { ambiguousClaimReason } from "../../../shared/pickup-refusal.ts";
import { closeStateDb, stateDb } from "../../../dispatch/lib/state.ts";
import { thisHost } from "../../../shared/liveness.ts";
import { currentIso } from "../../../shared/time.ts";
import { claimLockKey } from "../../../shared/pickup/claim-lock.ts";
import {
  claimMarkerBody,
  claimOutcomeBody,
} from "../../../shared/pickup/claim-marker.ts";
import { cli } from "./claim-cli.ts";

test("uses the resolved tracker namespace in a claim lock key", () => {
  expect(
    claimLockKey({ adapter: "github", team: "jig-harness/jig" }, "#12"),
  ).toBe("github:jig-harness/jig:#12");
  expect(
    claimLockKey({ adapter: "github", team: "another/repository" }, "#12"),
  ).not.toBe("github:jig-harness/jig:#12");
  expect(
    claimLockKey({ adapter: "github", team: "Jig-Harness/Jig" }, "#12"),
  ).toBe("github:jig-harness/jig:#12");
});

test("the tracker CLI distinguishes a held claim lock from a refusal", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-lock-cli-"));
  const env = { HOME: home, USERPROFILE: home, JIG_LAUNCH: "" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const first = cli([], [], undefined, {
    env,
    async beforeReply(op) {
      if (op !== "TrackerAssign") return;
      entered.resolve();
      await release.promise;
    },
  });
  try {
    await Promise.race([
      entered.promise,
      first.then((out) => {
        throw new Error(
          `first claim left before acquiring the lock: ${out.stderr}`,
        );
      }),
    ]);
    const second = await cli([], [], undefined, { env });
    expectSpawnExit(second, 12);
    expect(JSON.parse(second.stdout)).toMatchObject({
      outcome: "retry",
      issue: "#5",
      why: "lock",
    });
    expect(second.writes).toEqual([]);
  } finally {
    release.resolve();
    const out = await first;
    rmSync(home, { recursive: true, force: true });
    expectSpawnExit(out, 0);
  }
}, 20000);

async function checkReplay(
  mode:
    | "fresh existing"
    | "post-write read failed"
    | "post-write read failed without marker"
    | "note write failed"
    | "stood down",
) {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-replay-"));
  const state = join(home, ".local", "state", "jig", "dispatch");
  const id = "20261111T060000Z-aaaaaaaa";
  const workspace = join(home, "workspace");
  const sibling = join(home, "sibling");
  mkdirSync(workspace);
  mkdirSync(sibling);
  const committed =
    mode === "post-write read failed without marker"
      ? "do_item:\n  claim_from: [todo]\n"
      : "do_item:\n  claim_marker: true\n  claim_from: [todo]\n";
  const record: LaunchRecord = {
    version: 1,
    id,
    token: "t",
    action: "pickup",
    repo: "acme/app",
    repoPath: "/r",
    pr: null,
    account: "a",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: "",
    createdAt: "2026-11-11T06:00:00.000Z",
    workspace: { id: "w", path: workspace },
    attempts: [],
    item: "#5",
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    servedPerson: "person",
  };
  const env = {
    HOME: home,
    USERPROFILE: home,
    JIG_LAUNCH: id,
    JIG_CONSUMER_ROOT: "",
    CODEX_THREAD_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
  };
  const args = ["--for", "person"];
  const options = { env, args, cwd: workspace };
  try {
    writeRecord(record, state);
    const outcome = () =>
      stateDb(state)
        .query(
          "SELECT outcome FROM pickup_claim_attempts WHERE launch = ? AND item = ?",
        )
        .get(id, "#5");
    let comments: Array<Record<string, unknown>> = [];
    if (mode === "note write failed")
      stateDb(
        state,
      ).run(`CREATE TRIGGER blocked_claim_note BEFORE INSERT ON pickup_claims
      BEGIN SELECT RAISE(ABORT, 'fixture note write failed'); END`);
    if (mode !== "fresh existing") {
      const first = await cli(
        [],
        ["person"],
        mode === "stood down" ? "other" : undefined,
        {
          ...options,
          committed,
          failReadAfterTransition: mode === "post-write read failed",
          ...(mode === "post-write read failed without marker"
            ? { failReadAfterTransitionCount: 3 }
            : {}),
        },
      );
      if (mode === "stood down") {
        expectSpawnExit(first, 4);
        expect(outcome()).toEqual({ outcome: "refused" });
        const stopped = await cli(
          ["In Progress"],
          ["person"],
          undefined,
          options,
        );
        expectSpawnExit(stopped, 3);
        expect(stopped.writes).toEqual([]);
        expect(JSON.parse(stopped.stdout).reason).toContain(
          "already refused its claim",
        );
        return;
      }
      if (mode === "note write failed") {
        expectSpawnExit(first, 3);
        expect(JSON.parse(first.stdout)).toMatchObject({
          why: "state",
          reason: expect.stringContaining(unnotedClaimReason(id, "#5")),
          updatedAt: "2026-01-02T00:00:00Z",
        });
        expect(
          first.writes.some((op) => op.includes(`"session":"${id}"`)),
        ).toBe(true);
        comments = first.comments;
        const rename = Bun.spawnSync(["git", "branch", "-m", "renamed"], {
          cwd: workspace,
        });
        expectSpawnExit(rename, 0);
        stateDb(state).run("DROP TRIGGER blocked_claim_note");
      } else if (mode === "post-write read failed without marker") {
        expectSpawnExit(first, 3);
        expect(JSON.parse(first.stdout)).toMatchObject({
          outcome: "refused",
          why: "state",
          reason: expect.stringContaining(ambiguousClaimReason(id, "#5")),
          updatedAt: "2026-01-02T00:00:00Z",
        });
        expect(outcome()).toEqual({ outcome: "refused" });
        return;
      } else {
        expectSpawnExit(first, 8);
      }
      if (mode === "post-write read failed") {
        comments = first.comments;
      }
      expect(
        first.writes.filter(
          (op) =>
            !op.startsWith("TrackerComment") &&
            !op.startsWith("TrackerDeleteComment"),
        ),
      ).toEqual(["TrackerAddLabels"]);
      expect(first.state).toEqual({
        labels: ["In Progress"],
        logins: ["person"],
      });
      expect(outcome()).toEqual({ outcome: "indeterminate" });
    }
    expect(notedPickupClaim("#5", env, state)).toBeNull();

    const replay = await cli(["In Progress"], ["person"], undefined, {
      ...options,
      comments,
      ...(mode === "fresh existing" ? { committed } : {}),
    });
    if (mode === "fresh existing") {
      expectSpawnExit(replay, 3);
      expect(JSON.parse(replay.stdout)).toMatchObject({
        outcome: "refused",
        why: "state",
      });
      return;
    }
    if (mode === "post-write read failed") {
      expectSpawnExit(replay, 4);
      expect(JSON.parse(replay.stdout)).toMatchObject({
        outcome: "stood_down",
        reason: expect.stringContaining("may have written"),
      });
      expect(notedPickupClaim("#5", env, state)).toBeNull();
      return;
    }
    expectSpawnExit(replay, 0);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      outcome: "claimed",
      issue: "#5",
      claimant: { name: "person" },
      state: "In Progress",
    });
    expect(replay.writes).toEqual([]);
    expect(notedPickupClaim("#5", env, state)?.id).toBe(id);
    expect(outcome()).toEqual({ outcome: "claimed" });
    const changed = await cli(["In Progress"], ["other"], undefined, {
      ...options,
    });
    expectSpawnExit(changed, 3);
    expect(changed.writes).toEqual([]);

    const wrongWorkspace = await cli(["In Progress"], ["person"], undefined, {
      env,
      args,
      committed: "do_item:\n  claim_from: [todo]\n",
      cwd: sibling,
    });
    expectSpawnExit(wrongWorkspace, 3);
    expect(JSON.parse(wrongWorkspace.stdout)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(wrongWorkspace.writes).toEqual([]);

    const other = "20261111T060000Z-bbbbbbbb";
    writeRecord({ ...record, id: other, item: "#6" }, state);
    const otherLaunch = await cli(["In Progress"], ["person"], undefined, {
      env: { ...env, JIG_LAUNCH: other },
      args,
      cwd: workspace,
    });
    expectSpawnExit(otherLaunch, 3);
    expect(JSON.parse(otherLaunch.stdout)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(otherLaunch.writes).toEqual([]);

    const predecessor = "20261111T050000Z-cccccccc";
    writeRecord(
      { ...record, id: predecessor, createdAt: "2026-11-11T05:00:00Z" },
      state,
    );
    const pending = await cli(["In Progress"], ["person"], undefined, options);
    expectSpawnExit(pending, 3);
    expect(JSON.parse(pending.stdout).reason).toContain(predecessor);
    expect(pending.writes).toEqual([]);

    expect(
      claimRecord(
        predecessor,
        {
          ...thisHost(),
          pid: 2_147_483_647,
          start: "",
          claimedAt: "2026-11-11T05:00:01Z",
        },
        state,
      ),
    ).toBe(true);
    const afterDeath = await cli(
      ["In Progress"],
      ["person"],
      undefined,
      options,
    );
    expectSpawnExit(afterDeath, 0);
    expect(afterDeath.writes).toEqual([]);

    stateDb(state)
      .query("UPDATE launches SET record = ? WHERE id = ?")
      .run("broken", predecessor);
    const corrupt = await cli(["In Progress"], ["person"], undefined, options);
    expectSpawnExit(corrupt, 3);
    expect(JSON.parse(corrupt.stdout).reason).toContain(
      "may hold #5 but cannot be read",
    );
    expect(corrupt.writes).toEqual([]);
    removeRecord(predecessor, state);

    const at = currentIso();
    const attempt = "foreign-attempt";
    const marker = {
      id: "IC_foreign",
      viewerDidAuthor: true,
      authorAssociation: "MEMBER",
      createdAt: at,
      body: claimMarkerBody({
        attempt,
        session: "foreign-session",
        branch: "main",
        claimant: "person",
        at,
      }),
    };
    const foreign = await cli(["In Progress"], ["person"], undefined, {
      ...options,
      comments: [marker],
    });
    expectSpawnExit(foreign, 3);
    expect(JSON.parse(foreign.stdout).reason).toContain(
      "another session's tracker claim marker",
    );
    expect(foreign.writes).toEqual([]);
    const afterRelease = await cli(["In Progress"], ["person"], undefined, {
      ...options,
      comments: [
        marker,
        {
          ...marker,
          id: "IC_released",
          body: claimOutcomeBody({ attempt, outcome: "released", at }),
        },
      ],
    });
    expectSpawnExit(afterRelease, 0);
    expect(afterRelease.writes).toEqual([]);
  } finally {
    closeStateDb(state);
    rmSync(home, { recursive: true, force: true });
  }
}

test.each([
  "fresh existing",
  "post-write read failed",
  "post-write read failed without marker",
  "note write failed",
  "stood down",
] as const)("dispatched claim recovery: %s", checkReplay, 20000);

test("does not replay an intent that never reached a tracker write", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-unwritten-intent-"));
  const state = join(home, ".local", "state", "jig", "dispatch");
  const id = "20261111T060000Z-aaaaaaaa";
  const workspace = join(home, "workspace");
  mkdirSync(workspace);
  const record: LaunchRecord = {
    version: 1,
    id,
    token: "t",
    action: "pickup",
    repo: "acme/app",
    repoPath: "/r",
    pr: null,
    account: "a",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: "",
    createdAt: "2026-11-11T06:00:00.000Z",
    workspace: { id: "w", path: workspace },
    attempts: [],
    item: "#5",
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    servedPerson: "person",
  };
  const env = {
    HOME: home,
    USERPROFILE: home,
    JIG_LAUNCH: id,
    JIG_CONSUMER_ROOT: "",
    CODEX_THREAD_ID: "",
    CLAUDE_CODE_SESSION_ID: "",
  };
  try {
    writeRecord(record, state);
    stateDb(state)
      .query(
        "INSERT INTO pickup_claim_attempts (launch, item, outcome) VALUES (?, ?, 'indeterminate')",
      )
      .run(id, "#5");
    const result = await cli(["In Progress"], ["person"], undefined, {
      env,
      args: ["--for", "person"],
      cwd: workspace,
      committed: "do_item:\n  claim_marker: true\n  claim_from: [todo]\n",
    });
    expectSpawnExit(result, 3);
    expect(JSON.parse(result.stdout)).toMatchObject({
      outcome: "refused",
      why: "state",
    });
    expect(
      result.writes.filter(
        (operation) =>
          !operation.startsWith("TrackerComment") &&
          !operation.startsWith("TrackerDeleteComment"),
      ),
    ).toEqual([]);
    expect(notedPickupClaim("#5", env, state)).toBeNull();
  } finally {
    closeStateDb(state);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a development claim refuses before writing when its database is live", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-unsafe-state-"));
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (
      ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH"].includes(
        key.toUpperCase(),
      )
    )
      delete env[key];
  const child = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "--eval",
      "console.log(require('node:os').userInfo().homedir)",
    ],
    { env },
  );
  expectSpawnExit(
    {
      ...child,
      stdout: child.stdout.toString(),
      stderr: child.stderr.toString(),
    },
    0,
  );
  const live = join(
    child.stdout.toString().trim(),
    ".local",
    "state",
    "jig",
    "dispatch",
  );
  const isolated = join(home, ".local", "state", "jig");
  mkdirSync(isolated, { recursive: true });
  symlinkSync(live, join(isolated, "dispatch"), "junction");
  try {
    const out = await cli([], ["person"], undefined, {
      args: ["--for", "person"],
      env: {
        HOME: home,
        USERPROFILE: home,
        JIG_LAUNCH: "20261111T060000Z-aaaaaaaa",
      },
    });
    expectSpawnExit(out, 3);
    expect(JSON.parse(out.stdout)).toMatchObject({
      outcome: "refused",
      why: "state",
      reason: expect.stringContaining("development checkout"),
    });
    expect(out.writes).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20000);
