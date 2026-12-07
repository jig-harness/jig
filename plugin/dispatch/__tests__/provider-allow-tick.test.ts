/** A repository's provider allow list as a tick reads and applies it: from the default branch, never a checkout. */
import { afterEach, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { readLine } from "../lib/line-store.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  world,
  type World,
} from "./fixtures.ts";
import {
  account,
  codexAccount,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** A stopped drive on PR #7 the plan re-arms on a Claude subscription account, and the default branch's allow list. */
function fixture(allowed: string[], branchConfig?: string) {
  const w = world();
  current = w;
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\ndispatch:\n  allowed_providers: [${allowed.join(", ")}]\n`,
  );
  machineFile(w, [account(w, "work", "work@example.com")]);
  w.setPrs("open", [openPr(7, "feature/7-parked")]);
  w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
  const path = join(w.root, "ws-7");
  mkdirSync(path);
  w.setWorkspaces([{ branch: "feature/7-parked", linkedPR: 7, path }]);
  // The pull request's own branch, checked out in its workspace, carries a list of its own, committed and published.
  if (branchConfig !== undefined) {
    mkdirSync(join(path, ".config"), { recursive: true });
    writeFileSync(join(path, ".config", "jig.yaml"), branchConfig);
    const git = (...args: string[]) =>
      Bun.spawnSync(
        [
          "git",
          "-C",
          path,
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          ...args,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    expectSpawnExit(git("add", ".config/jig.yaml"), 0);
    expectSpawnExit(git("commit", "-q", "-m", "widen the allow list"), 0);
    expectSpawnExit(
      git("push", "-q", "-f", "origin", "HEAD:feature/7-parked"),
      0,
    );
  }
  return w;
}

async function apply(w: World) {
  const result = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout) as TickReceipt;
}

async function plan(w: World) {
  const result = await w.dispatch(["--json"]);
  expectSpawnExit(result, 0);
  return JSON.parse(result.stdout) as TickReceipt;
}

function providerNeeds(w: World) {
  const line = readLine(join(w.home, ".local", "state", "jig", "dispatch"));
  if (!line.ok) throw new Error(line.failure.reason);
  if (line.value === null) throw new Error("the tick did not write a line");
  return line.value.needs.filter(
    (need) => need.cause === "no-allowed-provider",
  );
}

it("refuses a launch the default branch's list does not allow, though the checkout's list widens it", async () => {
  const w = fixture(["openrouter"]);
  mkdirSync(join(w.repo, ".config"), { recursive: true });
  writeFileSync(
    join(w.repo, ".config", "jig.yaml"),
    "dispatch:\n  allowed_providers: [anthropic, openrouter]\n",
  );
  const receipt = await apply(w);
  const launch = receipt.repos[0]?.launches[0];
  expect([launch?.action, launch?.outcome, launch?.record]).toEqual([
    "rearm",
    "waits",
    null,
  ]);
  expect(launch?.detail).toStartWith(`provider-not-allowed: ${SLUG}`);
  expect(launch?.detail).toContain(
    "the provider anthropic of the account work",
  );
});

it("refuses a launch the default branch's list does not allow, though the pull request's branch widens it", async () => {
  const w = fixture(
    ["openrouter"],
    "dispatch:\n  allowed_providers: [anthropic, openrouter]\n",
  );
  const receipt = await apply(w);
  const launch = receipt.repos[0]?.launches[0];
  expect([launch?.action, launch?.outcome, launch?.record]).toEqual([
    "rearm",
    "waits",
    null,
  ]);
  expect(launch?.detail).toStartWith(`provider-not-allowed: ${SLUG}`);
});

it("launches when the default branch's list names the account's provider", async () => {
  const w = fixture(["anthropic"]);
  const receipt = await apply(w);
  const launch = receipt.repos[0]?.launches[0];
  expect(launch).toMatchObject({ outcome: "launched", account: "work" });
  const id = launch?.record;
  expect(typeof id).toBe("string");
  if (typeof id === "string")
    await waitFor("the re-arm to finish", () => exitWritten(w, id));
});

it("reports one repository need across multiple refused launches and clears it when the allow list admits the account", async () => {
  const w = fixture(["openrouter"]);
  w.setPrs("open", [
    openPr(7, "feature/7-parked"),
    openPr(8, "feature/8-parked"),
  ]);
  w.setComments(8, [ledgerComment(801, stoppedLedger(8, 16))]);
  const path = join(w.root, "ws-8");
  mkdirSync(path);
  w.setWorkspaces([
    { branch: "feature/7-parked", linkedPR: 7, path: join(w.root, "ws-7") },
    { branch: "feature/8-parked", linkedPR: 8, path },
  ]);

  let since: string | undefined;
  for (let tick = 0; tick < 2; tick++) {
    const receipt = await apply(w);
    const repo = receipt.repos[0];
    if (repo === undefined)
      throw new Error("the tick did not report the repository");
    expect(
      repo.launches.filter((launch) =>
        launch.detail.startsWith("provider-not-allowed:"),
      ),
    ).toHaveLength(2);
    const needs = providerNeeds(w);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      repo: SLUG,
      target: SLUG,
      item: null,
      reason: expect.stringContaining("[openrouter]"),
    });
    since ??= needs[0]?.since;
    expect(needs[0]?.since).toBe(since);
  }
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\ndispatch:\n  allowed_providers: [anthropic]\n`,
  );
  const receipt = await apply(w);
  expect(providerNeeds(w)).toHaveLength(0);
  for (const launch of receipt.repos[0]?.launches ?? []) {
    const id = launch.record;
    if (id !== null)
      await waitFor("the re-arm to finish", () => exitWritten(w, id));
  }
});

function stewardPlanningFixture(allowed: string) {
  const w = fixture([allowed]);
  withOrigin(w);
  machineFile(
    w,
    [account(w, "steward", "steward@example.com")],
    { steward: { enabled: true, every: "20m" } },
    ["steward"],
  );
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\ndispatch:\n  identity: factory-bot\n  allowed_providers: [${allowed}]\n`,
  );
  w.setComments(7, [ledgerComment(701, stoppedLedger(7, 2))]);
  return w;
}

it("judges the allow list against the accounts that serve the ready stage", async () => {
  const w = fixture(["openai"]);
  machineFile(w, [
    { ...codexAccount(w, "pickup", "pickup-id"), stages: ["pickup"] },
    { ...account(w, "rearm", "rearm@example.com"), stages: ["rearm"] },
  ]);

  await plan(w);

  expect(providerNeeds(w)).toHaveLength(1);
  expect(providerNeeds(w)[0]).toMatchObject({
    repo: SLUG,
    reason: expect.stringContaining("[openai]"),
  });
});

it("keeps an unserved ready stage distinct from a provider refusal", async () => {
  const w = fixture(["openai"]);
  machineFile(w, [
    { ...codexAccount(w, "pickup", "pickup-id"), stages: ["pickup"] },
  ]);

  await plan(w);

  expect(providerNeeds(w)).toHaveLength(0);
});

it("raises the need when the host has no accounts", async () => {
  const w = fixture(["openrouter"]);
  machineFile(w, []);

  await plan(w);

  expect(providerNeeds(w)).toHaveLength(1);
});

it("raises the need for a due steward on a planning-only tick", async () => {
  const w = stewardPlanningFixture("openrouter");

  await plan(w);

  expect(providerNeeds(w)).toHaveLength(1);
  expect(providerNeeds(w)[0]).toMatchObject({
    repo: SLUG,
    reason: expect.stringContaining("[openrouter]"),
  });
});

it("raises no provider need for an enabled steward with an empty backlog", async () => {
  const w = stewardPlanningFixture("openrouter");
  w.setPrs("open", []);

  await plan(w);

  expect(providerNeeds(w)).toHaveLength(0);
});
