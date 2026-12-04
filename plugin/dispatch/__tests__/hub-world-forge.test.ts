/**
 * dispatch: an enrolled host's tick reads its forge part through the hub's
 * copy (`lib/hub-forge.ts`). Over one fixture (a drive running, a drive
 * stopped, a merge with no follow-up marker, an assigned item), a tick whose
 * hub holds a fresh copy plans what a direct tick plans, its drive ledgers
 * and its merged pull request's follow-up included, and asks the forge for
 * none of the forge part's reads: no repository query, no pull request
 * listing, no comment listing, no configuration file. A hub that stops
 * answering after the repository's read, or holds a pull request's comments
 * in part, sends that part to the forge, and the plan stays the same. Each
 * tick runs in a child with its own home (fixtures.ts).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentIso, currentMs, isoFromMs } from "../../shared/time.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  assignedIssue,
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  type Copy,
  fromCopy,
  heldCopy,
  publishConfig,
  type ReadAnswer,
  signedHub,
} from "./hub-copy-fixture.ts";
import { account, dispatchState, machineFile } from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  followup_command: /followup
`;

const STAGES = ["rearm", "pickup", "followup"];
const HOUR_MS = 60 * 60_000;

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const created = isoFromMs(currentMs() - 3 * HOUR_MS);
const mergedAt = isoFromMs(currentMs() - HOUR_MS);
const since = isoFromMs(currentMs() - 2 * HOUR_MS);

/** An open pull request with every field the forge gives one. */
const fullPr = (number: number, extra: Record<string, unknown> = {}) => ({
  ...openPr(number, `feature/${number}`),
  body: `Closes #${number + 100}`,
  createdAt: created,
  updatedAt: created,
  baseRefOid: "b".repeat(40),
  isDraft: false,
  isCrossRepository: false,
  author: { login: "maintainer", is_bot: false },
  ...extra,
});

/**
 * PR #7's drive running, PR #8's stopped with no exit (a failing check and
 * two unresolved threads), PR #5 merged an hour ago with no marker, issue
 * #12 assigned. The configuration is on the forge and on the origin's
 * default branch alike.
 */
function fixture(): World {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  const running = stoppedLedger(7, undefined);
  running.driver = {
    ...running.driver,
    state: "running",
    heartbeat: currentIso(),
  };
  w.setPrs("open", [
    fullPr(7),
    fullPr(8, {
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "ci",
          detailsUrl: "https://ci.example/run/8",
          conclusion: "FAILURE",
        },
      ],
    }),
  ]);
  writeFileSync(join(w.dir, "threads-8"), "2");
  w.setComments(7, [ledgerComment(701, running)]);
  w.setComments(8, [ledgerComment(801, stoppedLedger(8, undefined))]);
  w.setPrs("merged", [
    { ...fullPr(5), mergedAt, updatedAt: mergedAt, body: "" },
  ]);
  w.setComments(5, []);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  withOrigin(w);
  publishConfig(w, CONFIG);
  return w;
}

/** What the first repository's receipt says: each action, each running drive, each unplaced target. */
const outcome = (receipt: TickReceipt | undefined) => {
  const repo = receipt?.repos[0];
  return {
    actions: (repo?.actions ?? []).map((a) => [a.stage, a.target, a.reason]),
    running: (repo?.running ?? []).map((r) => JSON.stringify(r)),
    unplaced: (repo?.unplaced ?? []).map((u) => [u.target, u.reason]),
  };
};

/** Enroll the fixture's host with the hub at `url`: its machine file names it, its credentials are held. */
function enroll(w: World, url: string, fingerprint: string): void {
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    { hub: { url, fingerprint } },
    STAGES,
  );
  const hub = join(dispatchState(w), "hub");
  mkdirSync(hub, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(hub, "credentials.json"),
    JSON.stringify({
      schema: "hub-credentials/v1",
      host: "fictional-test-host",
      credential: "h".repeat(43),
      watchCredential: "w".repeat(43),
      expiresAt: currentMs() + 60_000,
      fingerprint,
      url,
    }),
    { mode: 0o600 },
  );
}

async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--followup-since", since, "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

/** The forge calls a tick made, one line each. */
const forgeCalls = (w: World): string[] => {
  const log = join(w.dir, "gh-calls.log");
  return existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
};

/** The forge part's own reads: what an enrolled tick served by its hub never makes. */
const FORGE_PART = [
  "DispatchRepository",
  "DispatchComments",
  "--state open",
  "--state merged",
  "/comments",
  "contents/.config/jig.yaml",
  "repo view",
];

/** The outcome of a tick over the fixture with no hub. */
async function directOutcome() {
  const w = fixture();
  machineFile(w, [account(w, "a", "a@example.com")], {}, STAGES);
  const receipt = await tick(w);
  w.close();
  current = null;
  return outcome(receipt);
}

/** A tick over the fixture whose hub answers its reads as `answering` says over the fixture's copy. */
async function hubTick(answering: (copy: Copy) => ReadAnswer) {
  const w = fixture();
  const hub = signedHub(answering(heldCopy(w)));
  try {
    enroll(w, hub.server.url.origin, hub.fingerprint);
    const receipt = await tick(w);
    return { receipt, hub, calls: forgeCalls(w) };
  } finally {
    await hub.server.stop(true);
  }
}

describe("an enrolled tick's forge part", () => {
  it("plans from the hub's copy what a direct tick plans, and reads none of it on the forge", async () => {
    const direct = await directOutcome();
    expect(
      direct.actions.map(([stage, target]) => `${stage} ${target}`),
    ).toEqual(["pickup #12", "rearm PR #8", "followup PR #5"]);
    const { receipt, hub, calls } = await hubTick(fromCopy);
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    // The repository, then its pull requests and merge, then nothing else of the forge part.
    expect(hub.reads.flat()).toContainEqual({
      kind: "pull",
      repository: SLUG,
      pull: 5,
    });
    expect(
      calls.filter((call) => FORGE_PART.some((part) => call.includes(part))),
    ).toEqual([]);
  }, 120_000);

  it("plans the same when the hub stops answering after the repository's read, and notes it", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      (copy) => (targets) =>
        targets.some((t) => t.kind === "pull") ? null : fromCopy(copy)(targets),
    );
    expect(receipt.hub?.code).toBeString();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
  }, 120_000);

  it("reads the forge for the whole forge part when the copy holds a pull request only in part", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const pull = copy.get("pull:8");
      if (pull !== undefined) delete pull.facts.closing;
      return fromCopy(copy);
    });
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
  }, 120_000);

  it("lists on the forge only the comments the copy does not hold", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const pull = copy.get("pull:8");
      if (pull !== undefined)
        pull.facts.commentsHeld = {
          value: false,
          version: 0,
          copiedAt: 0,
          confirmedAt: 0,
        };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("issues/8/comments"))).toBe(true);
    expect(calls.some((call) => call.includes("issues/7/comments"))).toBe(
      false,
    );
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
  }, 120_000);
});
