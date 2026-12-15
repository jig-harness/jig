/**
 * dispatch: an enrolled tick never acts on a stale or marked hub listing of
 * open pull requests, holds `openPulls` to its stated freshness bound (shorter
 * than `background`), and reads a pull request named by a `jig send` wake
 * whether or not the listing names it (a listed copy may predate the send's
 * write); a wake it could not read is kept for the waiter's next turn.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { pendingRequests, requestReasons, wakeDir } from "../../shared/wake.ts";
import {
  formatWakePulls,
  parseWakePulls,
  takeWakePulls,
  WAKE_PULLS_ENV,
  wakePullsFromReasons,
} from "../lib/tick-starter.ts";
import {
  FRESHNESS_BOUND_MS,
  OPEN_PULLS_FRESHNESS_BOUND_MS,
} from "../lib/world-view.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { forgeComment } from "../../skills/drive-pr/__tests__/ledger-forge-fixtures.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import {
  ledgerComment,
  SLUG,
  stoppedLedger,
  TICK_CONFIG,
  type World,
} from "./fixtures.ts";
import {
  type Copy,
  type CopyTarget,
  fromCopy,
  heldCopy,
  publishConfig,
  type ReadAnswer,
  signedHub,
} from "./hub-copy-fixture.ts";
import {
  asked,
  closeFixture,
  enroll,
  fixture,
  FORGE_PART,
  forgeCalls,
  fullPr,
  hubTick,
  making,
  outcome,
  since,
  tick,
} from "./hub-world-forge-fixture.ts";
import type { TickReceipt } from "../receipts.ts";

afterEach(closeFixture);

const MINUTE_MS = 60_000;

/** The forge's own failure record for the first repository, or "" when it read. */
const unreadForge = (receipt: TickReceipt) =>
  receipt.repos[0]?.records.find(
    (record) => record.record === "forge" && record.ok === false,
  )?.detail ?? "";

const LABELED_CONFIG = `${TICK_CONFIG}  labels:
    enabled: true
`;

/** Enable dispatch labels and add a newly opened PR #19 carrying `jig:drive` (no ledger yet) on the forge. */
function withNewDrivePr(w: World) {
  w.setConfig(LABELED_CONFIG);
  publishConfig(w, LABELED_CONFIG);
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
    fullPr(19, {
      labels: [{ name: "jig:drive" }],
      createdAt: isoFromMs(currentMs() - MINUTE_MS),
      updatedAt: isoFromMs(currentMs() - MINUTE_MS),
    }),
  ]);
  w.setComments(19, []);
}

describe("open pull request listing freshness on an enrolled tick", () => {
  it("states the intended bound for openPulls, shorter than the background class", () => {
    expect(OPEN_PULLS_FRESHNESS_BOUND_MS).toBe(15 * MINUTE_MS);
    expect(OPEN_PULLS_FRESHNESS_BOUND_MS).toBeGreaterThan(0);
    expect(OPEN_PULLS_FRESHNESS_BOUND_MS).toBeLessThan(
      FRESHNESS_BOUND_MS.background,
    );
  });

  it("extracts, encodes and consumes pull requests named by jig send wake reasons", () => {
    const pulls = wakePullsFromReasons([
      `send: drive drive@${SLUG.toUpperCase()}#19`,
      `send: rearm drive@${SLUG}#19`,
      `send: hold drive@${SLUG}#22`,
      "probe: forge changed",
      `send: assign pickup@${SLUG}#42`,
    ]);
    expect(pulls).toEqual([
      { repository: SLUG, pull: 19 },
      { repository: SLUG, pull: 22 },
    ]);
    const encoded = formatWakePulls(pulls);
    expect(encoded).toBe(`${SLUG}#19,${SLUG}#22`);
    expect(parseWakePulls(encoded)).toEqual(pulls);

    const env: NodeJS.ProcessEnv = { [WAKE_PULLS_ENV]: encoded };
    expect(takeWakePulls(env)).toEqual(pulls);
    expect(env[WAKE_PULLS_ENV]).toBeUndefined();

    // A batch larger than one hub read page still names every pull request:
    // the waiter removes every request its run took, so none may be dropped.
    const many = Array.from(
      { length: 120 },
      (_, index) => `send: drive drive@${SLUG}#${index + 1}`,
    );
    const manyPulls = wakePullsFromReasons(many);
    expect(manyPulls).toHaveLength(120);
    expect(parseWakePulls(formatWakePulls(manyPulls))).toHaveLength(120);
  });

  it("reads open pull requests on the forge and names the cause in hubNotServed when the hub answers a marked repo copy stale inside the bound", async () => {
    const { receipt, calls } = await hubTick((copy: Copy): ReadAnswer => {
      const repo = copy.get("repo") as CopyTarget;
      // Confirmed 1 minute ago (inside the open-pulls bound), missing PR #19,
      // and answered stale with `refresh-pending` because a delivery marked it.
      repo.confirmedAt = currentMs() - MINUTE_MS;
      repo.facts.openPulls = {
        value: [7, 8],
        confirmedAt: repo.confirmedAt,
      };
      copy.delete("pull:19");
      return (targets) => {
        const answered = fromCopy(copy)(targets) ?? [];
        return targets[0]?.kind === "repo"
          ? {
              targets: answered,
              failures: [
                { index: 0, code: "unreachable", cause: "refresh-pending" },
              ],
            }
          : answered;
      };
    }, withNewDrivePr);

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
    expect(receipt.repos[0]?.hubNotServed).toContainEqual({
      part: "forge",
      code: "not-held",
      reason: expect.stringContaining(
        "a background read of it is already scheduled",
      ),
    });
  }, 120_000);

  it("does not take an open pull request listing confirmed longer ago than the stated bound even when it is inside the background bound", async () => {
    const staleAgeMs = OPEN_PULLS_FRESHNESS_BOUND_MS + MINUTE_MS;
    expect(staleAgeMs).toBeLessThan(FRESHNESS_BOUND_MS.background);
    const { receipt, calls } = await hubTick((copy: Copy): ReadAnswer => {
      const repo = copy.get("repo") as CopyTarget;
      repo.confirmedAt = currentMs() - staleAgeMs;
      repo.facts.openPulls = {
        value: [7, 8],
        confirmedAt: repo.confirmedAt,
      };
      copy.delete("pull:19");
      return fromCopy(copy);
    }, withNewDrivePr);

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
    expect(receipt.repos[0]?.hubNotServed).toContainEqual({
      part: "forge",
      code: "not-held",
      reason: expect.stringMatching(/outside the bound/),
    });
  }, 120_000);

  it("reads a pull request named by a jig send wake on the forge when a fresh hub listing lacks it and the hub holds no copy of it", async () => {
    const { receipt, hub, calls } = await hubTick(
      (copy: Copy): ReadAnswer => {
        const repo = copy.get("repo") as CopyTarget;
        // Fresh repo copy confirmed 1 minute ago, lacking PR #19.
        repo.confirmedAt = currentMs() - MINUTE_MS;
        repo.facts.openPulls = {
          value: [7, 8],
          confirmedAt: repo.confirmedAt,
        };
        copy.delete("pull:19");
        return fromCopy(copy);
      },
      withNewDrivePr,
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(asked(hub, 19)).toBe(true);
    // Only PR #19 falls back to the forge; the rest of the repository stays on the copy.
    expect(making(calls, FORGE_PART)).toEqual([]);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  it("reads a pull request named by a jig send wake on the forge when the hub's copy predates the wake's request", async () => {
    const copyConfirmedAt = currentMs() - MINUTE_MS;
    const { receipt, hub, calls } = await hubTick(
      (copy: Copy): ReadAnswer => {
        const repo = copy.get("repo") as CopyTarget;
        repo.confirmedAt = copyConfirmedAt;
        repo.facts.openPulls = {
          value: [7, 8],
          confirmedAt: repo.confirmedAt,
        };
        // pull:19 is held in the hub copy with jig:drive, but its confirmation
        // predates the send's label write that asked for this wake.
        const pull19 = copy.get("pull:19") as CopyTarget;
        pull19.confirmedAt = copyConfirmedAt;
        return fromCopy(copy);
      },
      withNewDrivePr,
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    const readIndex = hub.reads.findIndex((targets) =>
      targets.some((target) => (target as { pull?: number }).pull === 19),
    );
    expect(readIndex).toBeGreaterThanOrEqual(0);
    // The wake is recorded after the send's write, so its read must ask for a
    // copy confirmed no earlier than the ticket that started this test. The
    // fixture's only copy is older, so that pull is read on the forge instead.
    expect(hub.bounds[readIndex]).toBeGreaterThan(copyConfirmedAt);
    expect(making(calls, FORGE_PART)).toEqual([]);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  it("adds a pull request a wake names to the listing read on its own when the repository query fails", async () => {
    const staleAgeMs = OPEN_PULLS_FRESHNESS_BOUND_MS + MINUTE_MS;
    const { receipt, calls } = await hubTick(
      (copy: Copy): ReadAnswer => {
        const repo = copy.get("repo") as CopyTarget;
        // The repository copy is outside the open-pulls bound, so the whole
        // forge part falls back; PR #19 lives only on the forge below.
        repo.confirmedAt = currentMs() - staleAgeMs;
        repo.facts.openPulls = {
          value: [7, 8],
          confirmedAt: repo.confirmedAt,
        };
        copy.delete("pull:19");
        return fromCopy(copy);
      },
      (w: World) => {
        withNewDrivePr(w);
        // The forge's open listing is eventually consistent and omits PR #19;
        // a read of #19 on its own still answers it.
        w.setPrs("open", [fullPr(7), fullPr(8)]);
        writeFileSync(
          join(w.dir, "prs-open-single.json"),
          JSON.stringify([
            fullPr(7),
            fullPr(8),
            fullPr(19, {
              labels: [{ name: "jig:drive" }],
              createdAt: isoFromMs(currentMs() - MINUTE_MS),
              updatedAt: isoFromMs(currentMs() - MINUTE_MS),
            }),
          ]),
        );
        w.failCall("query DispatchRepository", "gh: HTTP 422");
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(making(calls, ["pr list"])).not.toEqual([]);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  /** A repository copy outside the open-pulls bound, so the hub serves no forge part, naming only PRs #7 and #8. */
  const staleCopyLacking19 = (copy: Copy): ReadAnswer => {
    const repo = copy.get("repo") as CopyTarget;
    repo.confirmedAt =
      currentMs() - (OPEN_PULLS_FRESHNESS_BOUND_MS + MINUTE_MS);
    repo.facts.openPulls = { value: [7, 8], confirmedAt: repo.confirmedAt };
    copy.delete("pull:19");
    return fromCopy(copy);
  };

  it("reports the listing unreadable when a wake-named pull request the fallback listing omits cannot be read on its own", async () => {
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        // The forge's listing is eventually consistent and omits PR #19,
        // and the read of #19 on its own is refused too.
        w.setPrs("open", [fullPr(7), fullPr(8)]);
        w.failCall("query DispatchRepository", "gh: HTTP 422");
        w.failCall("number=19", "gh: HTTP 422");
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
      1,
    );

    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).not.toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
    expect(unreadForge(receipt)).toContain("PR #19");
  }, 120_000);

  it("reports the listing unreadable when the repository query omits a wake-named pull request that cannot be read on its own", async () => {
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        // The repository's query reads, but its open listing omits PR #19
        // while it is eventually consistent, and the read of #19 on its own
        // is refused.
        w.setPrs("open", [fullPr(7), fullPr(8)]);
        w.failCall("number=19", "gh: HTTP 422");
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
      1,
    );

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(outcome(receipt).actions).not.toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
    expect(unreadForge(receipt)).toContain("PR #19");
  }, 120_000);

  it("keeps the listing readable when a wake-named pull request it omits answers as merged", async () => {
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        w.setPrs("open", [fullPr(7), fullPr(8)]);
        w.failCall("query DispatchRepository", "gh: HTTP 422");
        // #19 reads on its own and is no longer open: the wake names a
        // settled pull request, not an unread one.
        writeFileSync(
          join(w.dir, "prs-open-single.json"),
          JSON.stringify([fullPr(19, { state: "MERGED" })]),
        );
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(unreadForge(receipt)).toBe("");
    expect(outcome(receipt).actions).not.toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  /** PR #19's node as the forge shows it after `jig send` wrote its label. */
  const sentCopyOf19 = () =>
    fullPr(19, {
      labels: [{ name: "jig:drive" }],
      createdAt: isoFromMs(currentMs() - MINUTE_MS),
      updatedAt: isoFromMs(currentMs() - MINUTE_MS),
    });

  it("re-reads a wake-named pull request the fallback listing already names, so a copy from before the send's write cannot consume the wake", async () => {
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        // The forge's open listing is eventually consistent: it names PR #19
        // from a copy that predates `jig send`'s label, while the read of #19
        // on its own has the drive request.
        w.setPrs("open", [
          fullPr(7),
          fullPr(8),
          fullPr(19, {
            createdAt: isoFromMs(currentMs() - MINUTE_MS),
            updatedAt: isoFromMs(currentMs() - MINUTE_MS),
          }),
        ]);
        w.failCall("query DispatchRepository", "gh: HTTP 422");
        writeFileSync(
          join(w.dir, "prs-open-single.json"),
          JSON.stringify([sentCopyOf19()]),
        );
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  it("re-reads a wake-named pull request the repository query already lists, so a copy from before the send's write cannot consume the wake", async () => {
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        w.setPrs("open", [
          fullPr(7),
          fullPr(8),
          fullPr(19, {
            createdAt: isoFromMs(currentMs() - MINUTE_MS),
            updatedAt: isoFromMs(currentMs() - MINUTE_MS),
          }),
        ]);
        writeFileSync(
          join(w.dir, "prs-open-single.json"),
          JSON.stringify([sentCopyOf19()]),
        );
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  it("keeps the wake of a pull request whose read failed, and the next woken tick re-arms it", async () => {
    const w = fixture();
    withNewDrivePr(w);
    // The forge's listing omits PR #19 while it is eventually consistent, and
    // this tick's read of #19 on its own is refused too.
    w.setPrs("open", [fullPr(7), fullPr(8)]);
    w.failCall("query DispatchRepository", "gh: HTTP 422");
    w.failCall("number=19", "gh: HTTP 422");
    const hub = signedHub(staleCopyLacking19(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const failed = await tick(
        w,
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: `${SLUG}#19`,
        },
        since,
        1,
      );
      expect(unreadForge(failed)).toContain("PR #19");
      const dir = wakeDir(join(w.home, ".local/state/jig/dispatch"), w.repo);
      expect(making(forgeCalls(w), ["DispatchOpenPull"])).toEqual([
        expect.stringContaining("number=19"),
      ]);
      const kept = requestReasons(dir, pendingRequests(dir));
      expect(kept).toEqual([`send: retry drive@${SLUG}#19`]);

      // The waiter takes that request on its next turn and names the pull to
      // the tick it starts, which reads it again and sees the drive request.
      const again = wakePullsFromReasons(kept);
      expect(again).toEqual([{ repository: SLUG, pull: 19 }]);
      rmSync(join(w.dir, "forge-fails.json"), { force: true });
      writeFileSync(
        join(w.dir, "prs-open-single.json"),
        JSON.stringify([sentCopyOf19()]),
      );
      const next = await tick(
        w,
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: formatWakePulls(again),
        },
        since,
      );
      expect(outcome(next).actions).toContainEqual([
        "rearm",
        "PR #19",
        expect.any(String),
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  const parkedAnswerComments = () => {
    const parked = stoppedLedger(19, DRIVE_EXIT.HITL_PARKED, {
      parked: [
        {
          key: "retry-budget",
          kind: "finding",
          reason: "Which retry budget should the client keep?",
          round: 2,
          at: "2026-10-30T21:00:00.000Z",
        },
      ],
    });
    const ledger = ledgerComment(1901, parked);
    const answer = {
      ...forgeComment(
        1902,
        "answer retry-budget: keep 3 retries",
        "maintainer",
        "MEMBER",
      ),
      created_at: "2026-10-30T22:00:00Z",
      updated_at: "2026-10-30T22:00:00Z",
    };
    return { ledger, answer };
  };

  /** Break the clone's origin remote so `hub-world.ts` `configuration()` falls back to `direct.configuration()`. */
  const breakCloneOrigin = (w: World) => {
    const url = Bun.spawnSync(
      ["git", "-C", w.repo, "remote", "get-url", "origin"],
      { env: w.env, stdout: "pipe" },
    )
      .stdout.toString()
      .trim();
    if (url.startsWith("/")) rmSync(url, { recursive: true, force: true });
    else
      Bun.spawnSync(
        [
          "git",
          "-C",
          w.repo,
          "remote",
          "set-url",
          "origin",
          join(w.dir, "gone.git"),
        ],
        { env: w.env },
      );
  };

  it("invalidates seeded repository-query comments for a wake-named pull request so lagging query comments cannot hide a send answer", async () => {
    const { ledger, answer } = parkedAnswerComments();
    const { receipt, calls } = await hubTick(
      staleCopyLacking19,
      (w: World) => {
        withNewDrivePr(w);
        // The repository query seeds PR #19's comments from before `jig send`
        // posted its answer; the individual comment listing carries the answer.
        writeFileSync(
          join(w.dir, "batch-comments-19.json"),
          JSON.stringify([ledger]),
        );
        w.setComments(19, [ledger, answer]);
        writeFileSync(
          join(w.dir, "prs-open-single.json"),
          JSON.stringify([sentCopyOf19()]),
        );
      },
      {
        JIG_STARTED_BY: "wake:send",
        [WAKE_PULLS_ENV]: `${SLUG}#19`,
      },
    );

    expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
    expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual([
      expect.stringContaining("number=19"),
    ]);
    expect(calls.some((call) => call.includes("issues/19/comments"))).toBe(
      true,
    );
    expect(outcome(receipt).actions).toContainEqual([
      "rearm",
      "PR #19",
      expect.any(String),
    ]);
  }, 120_000);

  it("keeps the wake of a pull request when opening the repository fails before observeRepo runs", async () => {
    const w = fixture();
    withNewDrivePr(w);
    // Both the repository query and the fallback lookup fail so openRepo
    // returns a refused report before observeRepo ever runs.
    w.failCall("query DispatchRepository", "gh: HTTP 500");
    w.failCall("repo view", "gh: HTTP 500");
    const hub = signedHub(staleCopyLacking19(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const failed = await tick(
        w,
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: `${SLUG}#19`,
        },
        since,
        1,
      );
      expect(failed.repos[0]?.refusedStep).toBe("lookup");
      const dir = wakeDir(join(w.home, ".local/state/jig/dispatch"), w.repo);
      expect(requestReasons(dir, pendingRequests(dir))).toEqual([
        `send: retry drive@${SLUG}#19`,
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("keeps the wake of a pull request when the open listing reads but its comment listing fails", async () => {
    const w = fixture();
    withNewDrivePr(w);
    // Open listing succeeds, but reading PR #19's comments fails so its drive
    // is classified unplaced with readFailed: true.
    w.failCall("issues/19/comments", "gh: HTTP 422");
    const hub = signedHub(staleCopyLacking19(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const failed = await tick(
        w,
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: `${SLUG}#19`,
        },
        since,
        1,
      );
      expect(unreadForge(failed)).toBe("");
      expect(failed.repos[0]?.unplaced).toContainEqual(
        expect.objectContaining({
          target: "PR #19",
          readFailed: true,
        }),
      );
      const dir = wakeDir(join(w.home, ".local/state/jig/dispatch"), w.repo);
      expect(requestReasons(dir, pendingRequests(dir))).toEqual([
        `send: retry drive@${SLUG}#19`,
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it.each([
    ["with full hub comments", true, false],
    ["without full hub comments", false, true],
  ])(
    "invalidates stale configuration-fallback query comments for a hub-served wake pull (%s)",
    async (_, commentsHeld, expectsRestComments) => {
      const { ledger, answer } = parkedAnswerComments();
      const { receipt, calls } = await hubTick(
        (copy: Copy): ReadAnswer => {
          const repo = copy.get("repo") as CopyTarget;
          repo.confirmedAt = currentMs() - MINUTE_MS;
          repo.facts.openPulls = {
            value: [7, 8, 19],
            confirmedAt: repo.confirmedAt,
          };
          const pull19 = copy.get("pull:19") as CopyTarget;
          pull19.confirmedAt = currentMs() + MINUTE_MS;
          if (!commentsHeld)
            pull19.facts.commentsHeld = {
              value: false,
              version: pull19.confirmedAt,
              copiedAt: pull19.confirmedAt,
              confirmedAt: pull19.confirmedAt,
            };
          return fromCopy(copy);
        },
        (w: World) => {
          withNewDrivePr(w);
          breakCloneOrigin(w);
          writeFileSync(
            join(w.dir, "batch-comments-19.json"),
            JSON.stringify([ledger]),
          );
          w.setComments(19, [ledger, answer]);
        },
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: `${SLUG}#19`,
        },
      );

      expect(making(calls, ["DispatchRepository"])).not.toEqual([]);
      expect(calls.filter((call) => call.includes("DispatchOpenPull"))).toEqual(
        [],
      );
      expect(calls.some((call) => call.includes("issues/19/comments"))).toBe(
        expectsRestComments,
      );
      expect(outcome(receipt).actions).toContainEqual([
        "rearm",
        "PR #19",
        expect.any(String),
      ]);
    },
    120_000,
  );

  it("retains the wake when a wake-named pull's launch-time fresh read fails during apply, and recovers on the next woken tick", async () => {
    const w = fixture();
    withNewDrivePr(w);
    // Push feature/19 to origin so the recovery tick can open its workspace and launch.
    const headSha = Bun.spawnSync(["git", "-C", w.repo, "rev-parse", "HEAD"], {
      env: w.env,
      stdout: "pipe",
    })
      .stdout.toString()
      .trim();
    Bun.spawnSync(
      [
        "git",
        "-C",
        w.repo,
        "push",
        "-q",
        "origin",
        "HEAD:refs/heads/feature/19",
      ],
      { env: w.env },
    );
    // Leave PR #7 (already running) as the only open PR in the lagging listing
    // and clear merges so PR #19 has a free launch slot on the recovery tick.
    w.setPrs("open", [fullPr(7)]);
    w.setPrs("merged", []);
    writeFileSync(
      join(w.dir, "prs-open-single.json"),
      JSON.stringify([{ ...sentCopyOf19(), headRefOid: headSha }]),
    );
    w.failCall("pr view 19", "gh: HTTP 500");
    const hub = signedHub(staleCopyLacking19(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const firstRun = await w.dispatch(
        ["--apply", "--followup-since", since, "--json"],
        undefined,
        {
          JIG_STARTED_BY: "wake:send",
          [WAKE_PULLS_ENV]: `${SLUG}#19`,
        },
      );
      expectSpawnExit(firstRun, 0);
      const first = JSON.parse(firstRun.stdout) as TickReceipt;
      expect(first.repos[0]?.launches).toContainEqual(
        expect.objectContaining({
          target: "PR #19",
          outcome: "waits",
          detail: expect.stringContaining("its ledger cannot be read again"),
        }),
      );
      const dir = wakeDir(join(w.home, ".local/state/jig/dispatch"), w.repo);
      const kept = requestReasons(dir, pendingRequests(dir));
      expect(kept).toEqual([`send: retry drive@${SLUG}#19`]);

      // Clear the transient launch-time read failure while the open listing
      // still omits PR #19: the retained wake lets the next woken tick find
      // PR #19 again and launch its drive.
      rmSync(join(w.dir, "forge-fails.json"), { force: true });
      for (const name of pendingRequests(dir))
        rmSync(join(dir, "pending", name), { force: true });
      const again = wakePullsFromReasons(kept);
      const secondRun = await w.dispatch(
        ["--apply", "--followup-since", since, "--json"],
        undefined,
        {
          JIG_STARTED_BY: "wake:retry",
          [WAKE_PULLS_ENV]: formatWakePulls(again),
        },
      );
      expectSpawnExit(secondRun, 0);
      const second = JSON.parse(secondRun.stdout) as TickReceipt;
      expect(second.repos[0]?.launches).toContainEqual(
        expect.objectContaining({
          target: "PR #19",
          outcome: "launched",
        }),
      );
      expect(pendingRequests(dir)).toEqual([]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
