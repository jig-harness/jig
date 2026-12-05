/**
 * dispatch: an enrolled host's tick reads its forge part through the hub's
 * copy (`lib/hub-forge.ts`). Over one fixture (a drive running, a drive
 * stopped, a merge with no follow-up marker, an assigned item), a tick whose
 * hub holds a fresh copy plans what a direct tick plans, its drive ledgers
 * and its merged pull request's follow-up included, and asks the forge for
 * none of the open pull requests' reads: no repository query, no open
 * listing, no comment listing of theirs, no configuration file; its merges
 * it lists on the forge. A hub that stops answering after the repository's
 * read, answers for another target, or holds a pull request in part sends
 * that part to the forge, says why where the answer did not read, and the
 * plan stays the same. A pull request whose comments the hub's copy holds by
 * a person it does not trust has them listed on the forge, where the host
 * may be told otherwise. A clone whose read fails sends the configuration to
 * the forge and says why. Each tick runs in a child with its own home
 * (fixtures.ts).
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
function enroll(
  w: World,
  url: string,
  fingerprint: string,
  paths = [w.repo],
): void {
  machineFile(
    w,
    [account(w, "a", "a@example.com")],
    {
      hub: { url, fingerprint },
      repositories: paths.map((path) => ({ path, stages: STAGES })),
    },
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

async function tick(
  w: World,
  env: Record<string, string> = {},
): Promise<TickReceipt & { stderr: string }> {
  const r = await w.dispatch(
    ["--followup-since", since, "--json"],
    undefined,
    env,
  );
  expectSpawnExit(r, 0);
  return { ...(JSON.parse(r.stdout) as TickReceipt), stderr: r.stderr };
}

/** The forge calls a tick made, one line each. */
const forgeCalls = (w: World): string[] => {
  const log = join(w.dir, "gh-calls.log");
  return existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
};

/**
 * The forge part's own reads of the open pull requests: what an enrolled
 * tick served by its hub never makes. Its merges it still lists on the forge.
 */
const FORGE_PART = [
  "DispatchRepository",
  "--state open",
  "issues/7/comments",
  "issues/8/comments",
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
async function hubTick(
  answering: (copy: Copy) => ReadAnswer,
  prepare: (w: World) => void = () => undefined,
  env: Record<string, string> = {},
) {
  const w = fixture();
  prepare(w);
  const hub = signedHub(answering(heldCopy(w)));
  try {
    enroll(w, hub.server.url.origin, hub.fingerprint);
    const receipt = await tick(w, env);
    return { receipt, hub, calls: forgeCalls(w) };
  } finally {
    await hub.server.stop(true);
  }
}

describe("an enrolled tick's forge part", () => {
  it("plans from the hub's copy what a direct tick plans, and reads none of its open pull requests on the forge", async () => {
    const direct = await directOutcome();
    expect(
      direct.actions.map(([stage, target]) => `${stage} ${target}`),
    ).toEqual(["pickup #12", "rearm PR #8", "followup PR #5"]);
    const { receipt, hub, calls } = await hubTick(fromCopy);
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    // The open pull requests from the hub; the merge, never swept there, from the forge.
    expect(hub.reads.flat()).toContainEqual({
      kind: "pull",
      repository: SLUG,
      pull: 8,
    });
    expect(hub.reads.flat()).not.toContainEqual({
      kind: "pull",
      repository: SLUG,
      pull: 5,
    });
    expect(calls.some((call) => call.includes("--state merged"))).toBe(true);
    expect(
      calls.filter((call) => FORGE_PART.some((part) => call.includes(part))),
    ).toEqual([]);
  }, 120_000);

  it("reads 50 pull requests in byte-bounded hub pages without a forge listing", async () => {
    const { receipt, hub, calls } = await hubTick(
      (copy) => {
        for (const [key, pull] of copy)
          if (key.startsWith("pull:"))
            pull.facts.large = {
              value: "🌊".repeat(7_000),
              confirmedAt: pull.confirmedAt,
            };
        return fromCopy(copy);
      },
      (w) =>
        w.setPrs(
          "open",
          Array.from({ length: 50 }, (_, index) => fullPr(index + 7)),
        ),
    );
    const pages = hub.reads.filter((targets) => targets[0]?.kind === "pull");
    expect(pages[0]).toHaveLength(50);
    expect(pages.length).toBeGreaterThan(1);
    expect(hub.answerBytes.every((size) => size <= 1_048_576)).toBe(true);
    expect(receipt.hub).toBeUndefined();
    const forge = receipt.repos[0]?.records.find(
      (record) => record.record === "forge" && record.ok,
    );
    expect(forge?.detail).toContain(
      "50 open pull request(s) (from the hub's copy",
    );
    expect(
      calls.filter(
        (call) =>
          [...FORGE_PART, "DispatchOpenPull", "DispatchComments"].some((part) =>
            call.includes(part),
          ) || /issues\/(?!5\/)[0-9]+\/comments/.test(call),
      ),
    ).toEqual([]);
  }, 120_000);

  it("reads 50 copies that fit only one per answer through delayed continuation pages", async () => {
    const { receipt, hub, calls } = await hubTick(
      (copy) => {
        for (const [key, pull] of copy)
          if (key.startsWith("pull:"))
            pull.facts.large = {
              value: "🌊".repeat(140_000),
              confirmedAt: pull.confirmedAt,
            };
        const serve = fromCopy(copy);
        // A hub that takes its time answering: one page per wave, so the
        // continuations only fit the window when they share one wave.
        return async (targets) => {
          await Bun.sleep(600);
          return serve(targets);
        };
      },
      (w) =>
        w.setPrs(
          "open",
          Array.from({ length: 50 }, (_, index) => fullPr(index + 7)),
        ),
    );
    const pages = hub.reads.filter((targets) => targets[0]?.kind === "pull");
    expect(pages[0]).toHaveLength(50);
    // The first page holds one copy; the 49 continuations ask one each.
    expect(pages).toHaveLength(50);
    expect(hub.answerBytes.every((size) => size <= 1_048_576)).toBe(true);
    expect(receipt.hub).toBeUndefined();
    const forge = receipt.repos[0]?.records.find(
      (record) => record.record === "forge" && record.ok,
    );
    expect(forge?.detail).toContain(
      "50 open pull request(s) (from the hub's copy",
    );
    expect(
      calls.filter(
        (call) =>
          [...FORGE_PART, "DispatchOpenPull", "DispatchComments"].some((part) =>
            call.includes(part),
          ) || /issues\/(?!5\/)[0-9]+\/comments/.test(call),
      ),
    ).toEqual([]);
  }, 120_000);

  it("reads only the oversized pull request on the forge", async () => {
    const direct = await directOutcome();
    const { receipt, calls, hub } = await hubTick((copy) => {
      const oversized = copy.get("pull:8");
      if (oversized === undefined) throw new Error("fixture has no PR #8");
      oversized.facts.large = {
        value: "🌊".repeat(270_000),
        confirmedAt: oversized.confirmedAt,
      };
      return fromCopy(copy);
    });
    expect(hub.answerBytes.every((size) => size <= 1_048_576)).toBe(true);
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=8"),
    ]);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
    expect(calls.some((call) => call.includes("issues/7/comments"))).toBe(
      false,
    );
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

  it("uses at most two hub reads per repository and isolates one timed-out pull read", async () => {
    const w = fixture();
    const healthy = ["example-org/other-repo", "example-org/third-repo"];
    const paths = [w.repo];
    for (const slug of healthy) {
      const path = join(w.root, slug.split("/")[1] as string);
      for (const args of [
        ["clone", "-q", w.repo, path],
        ["-C", path, "config", "remote.origin.gh-resolved", slug],
      ])
        expectSpawnExit(
          Bun.spawnSync(["git", ...args], { env: w.env }),
          0,
          `git ${args[0]}`,
        );
      paths.push(path);
    }
    writeFileSync(
      join(w.dir, "orca-repos.json"),
      JSON.stringify({
        repos: [SLUG, ...healthy].map((slug, index) => ({
          id: `repo-${index + 1}`,
          path: paths[index],
          gitRemoteIdentity: { canonicalKey: `github.com/${slug}` },
        })),
      }),
    );

    const copy = heldCopy(w);
    const inactive = copy.get("pull:8");
    if (inactive === undefined) throw new Error("the fixture must hold PR #8");
    inactive.confirmedAt = currentMs() - HOUR_MS;
    const neverAnswers = Promise.withResolvers<null>();
    const hub = signedHub(
      (targets) => {
        const repository = targets[0]?.repository;
        if (repository === SLUG && targets[0]?.kind === "pull")
          return neverAnswers.promise;
        return (
          fromCopy(copy)(targets)?.map((target) =>
            target?.kind === "repo"
              ? {
                  ...target,
                  facts: { ...target.facts, slug: { value: repository } },
                }
              : target,
          ) ?? null
        );
      },
      [SLUG, ...healthy],
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint, paths);
      const receipt = await tick(w, { JIG_LOG: "debug" });
      expect(hub.reads).toHaveLength(6);
      expect(receipt.hub?.code).toBe("unreachable");
      expect(receipt.stderr).toMatch(
        /the hub read failed.*repository=example-org\/example-repo.*pull:7.*elapsedMs=\d+.*gave no answer within/,
      );
      const forge = (slug: string) =>
        receipt.repos
          .find((repo) => repo.slug === slug)
          ?.records.find((record) => record.record === "forge" && record.ok)
          ?.detail;
      expect(forge(SLUG)).toBeString();
      expect(forge(SLUG)).not.toContain("from the hub's copy");
      for (const slug of healthy)
        expect(forge(slug), receipt.stderr).toContain("from the hub's copy");
    } finally {
      neverAnswers.resolve(null);
      await hub.server.stop(true);
    }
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

  it("reads the forge, and says why, when the hub answers for another pull request than the one asked", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      (copy) => (targets) =>
        fromCopy(copy)(targets)?.map((target) =>
          target?.target === "pull:8"
            ? { ...target, target: "pull:9" }
            : target,
        ) ?? null,
    );
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
    expect(receipt.stderr).toContain("the hub answered pull:9 for PR #8");
  }, 120_000);

  it("reads the configuration on the forge, and says why, when the clone's remote names another repository", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick(
      fromCopy,
      (w) => {
        const r = Bun.spawnSync(
          [
            "git",
            "-C",
            w.repo,
            "config",
            "--add",
            "remote.origin.url",
            "/elsewhere",
          ],
          { env: w.env, stdout: "pipe", stderr: "pipe" },
        );
        expectSpawnExit(r, 0, "git config --add");
      },
      { JIG_LOG: "debug" },
    );
    expect(outcome(receipt)).toEqual(direct);
    expect(receipt.stderr).toContain(
      "the configuration file was not read in the clone",
    );
    expect(receipt.stderr).toContain("2 URLs");
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      true,
    );
  }, 120_000);

  it("lists on the forge the comments of a person the hub's copy reads as untrusted, as a private member reads outside the organization", async () => {
    const direct = await directOutcome();
    const { receipt, calls } = await hubTick((copy) => {
      const ledger = copy.get("pull:8")?.facts["comment:801"] as
        | { value: Record<string, unknown> }
        | undefined;
      if (ledger !== undefined)
        ledger.value = { ...ledger.value, association: "CONTRIBUTOR" };
      return fromCopy(copy);
    });
    expect(outcome(receipt)).toEqual(direct);
    expect(calls.some((call) => call.includes("issues/8/comments"))).toBe(true);
    expect(calls.some((call) => call.includes("DispatchRepository"))).toBe(
      false,
    );
  }, 120_000);
});
