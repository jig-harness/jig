import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  writeRecord,
  type LaunchRecord,
} from "../../../dispatch/lib/launches.ts";
import { notePickupClaim } from "../../../dispatch/lib/pickup-claim.ts";
import { closeStateDb } from "../../../dispatch/lib/state.ts";
import { claimLockKey } from "../scripts/lib/claim-lock.ts";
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

test("only the pickup that recorded the live served claim can replay it", async () => {
  const home = mkdtempSync(join(tmpdir(), "jig-claim-replay-"));
  const state = join(home, ".local", "state", "jig", "dispatch");
  const id = "20261111T060000Z-aaaaaaaa";
  const workspace = join(home, "workspace");
  const sibling = join(home, "sibling");
  mkdirSync(workspace);
  mkdirSync(sibling);
  const committed = "do_item:\n  claim_marker: true\n  claim_from: [todo]\n";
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
  };
  const args = ["--for", "person"];
  try {
    writeRecord(record, state);
    expect(notePickupClaim("#5", env, state)).toMatchObject({
      ok: true,
      value: { noted: true },
    });

    const replay = await cli(["In Progress"], ["person"], undefined, {
      env,
      args,
      committed,
      cwd: workspace,
    });
    expectSpawnExit(replay, 0);
    expect(JSON.parse(replay.stdout)).toMatchObject({
      outcome: "claimed",
      issue: "#5",
      claimant: { name: "person" },
      state: "In Progress",
    });
    expect(replay.writes).toEqual([]);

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

    const otherLaunch = await cli(["In Progress"], ["factory"], undefined, {
      env: { ...env, JIG_LAUNCH: "20261111T060000Z-bbbbbbbb" },
    });
    expectSpawnExit(otherLaunch, 3);
    expect(JSON.parse(otherLaunch.stdout)).toMatchObject({
      outcome: "refused",
      why: "in_progress",
    });
    expect(otherLaunch.writes).toEqual([]);
  } finally {
    closeStateDb(state);
    rmSync(home, { recursive: true, force: true });
  }
});
