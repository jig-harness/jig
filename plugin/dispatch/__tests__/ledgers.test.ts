/** dispatch: each row of the ledger-to-class table, first match wins. */
import { describe, expect, it } from "bun:test";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { rearmStopOf } from "../lib/sources/ledger-helpers.ts";
import {
  readsBaseHead,
  replaceable,
  stopEvidence,
} from "../lib/sources/ledger-stop-evidence.ts";
import { type Classified, classifyLedger } from "../lib/sources/ledgers.ts";
import { checkedCoordinationListing } from "../lib/tick-comments.ts";
import { stoppedLedger } from "./fixtures.ts";

const NOW = Date.parse("2026-10-31T00:00:00.000Z");
const WINDOW = 240 * 60_000;

function running(minutesAgo: number) {
  const ledger = stoppedLedger(7, undefined);
  return {
    ...ledger,
    driver: {
      ...ledger.driver,
      state: "running" as const,
      heartbeat: new Date(NOW - minutesAgo * 60_000).toISOString(),
    },
  };
}

const classOf = (
  exit: number | undefined,
  park?: Parameters<typeof classifyLedger>[3],
) => classifyLedger(stoppedLedger(7, exit), NOW, WINDOW, park).class;

describe("classifyLedger", () => {
  it("fails closed when a fresh coordination read cannot verify its author", () => {
    expect(
      checkedCoordinationListing("example/widget", 7, [
        {
          body: "<!-- drive-pr-ledger -->\n{}",
          authorRepositoryWriter: null,
        },
      ]),
    ).toEqual({
      ok: false,
      failure: {
        code: "unreadable",
        reason:
          "a coordination record author's repository permission could not be verified",
      },
    });
  });

  it("fails closed when a takeover claim's author cannot be verified", () => {
    expect(
      checkedCoordinationListing("example/widget", 7, [
        {
          body: "<!-- drive-pr-takeover-claim -->\n{}",
          authorRepositoryWriter: null,
        },
      ]).ok,
    ).toBe(false);
  });

  it("reads a running driver by its heartbeat against the lease window", () => {
    expect(classifyLedger(running(10), NOW, WINDOW).class).toBe("driven");
    expect(classifyLedger(running(241), NOW, WINDOW).class).toBe("silent");
  });

  it("reads each stopped exit as the table says", () => {
    expect([5, 20].map((e) => classOf(e))).toEqual(["done", "done"]);
    expect([18, 19].map((e) => classOf(e))).toEqual([
      "stopped-by-person",
      "stopped-by-person",
    ]);
    expect(classOf(undefined)).toBe("re-armable");
    expect(classOf(16)).toBe("re-armable");
    expect(classOf(4)).toBe("re-armable");
    expect(classOf(12)).toBe("unplaced");
    expect([11, 13].map((e) => classOf(e))).toEqual(["refused", "refused"]);
    expect([1, 2, 6, 7, 99].map((e) => classOf(e))).toEqual(
      Array(5).fill("needs-person"),
    );
  });

  // A stall, a spent CI-repair budget and a recurring pass deadline are
  // re-driven once per head commit; a generic exit 1, a crash, stays a
  // person's unless its pull request conflicts, when its conflict-resolve
  // round is owed.
  it("re-drives a stall, a spent CI-repair budget or a pass deadline once per head, and keeps a crash a person's", () => {
    const head = "c".repeat(40);
    const forge = { head, mergeable: "CONFLICTING" };
    const kinds = { 14: "stall", 21: "ci-repair", 15: "deadline" } as const;
    for (const exit of [14, 21, 15] as const) {
      const placed = classifyLedger(
        stoppedLedger(7, exit),
        NOW,
        WINDOW,
        undefined,
        forge,
      );
      expect(placed.class).toBe("stale");
      expect(placed.stale).toMatchObject({
        change: `head ${head}, stopped ${exit}`,
        mechanicalStop: kinds[exit],
      });
      // Only the pass deadline draws on the recovery budget.
      expect(placed.stale?.recovery).toBe(exit === 15 ? true : undefined);
      // A stall that never measured its leftovers stays bound to its tree; a deadline that never measured does not.
      if (exit === 14) expect(placed.stale?.tree).toBeDefined();
      else expect(placed.stale?.tree).toBeUndefined();
      expect(
        classifyLedger(stoppedLedger(7, exit), NOW, WINDOW, undefined, {
          head: null,
          mergeable: "MERGEABLE",
        }).class,
      ).toBe("unplaced");
    }
    const crash = classifyLedger(
      stoppedLedger(7, 2),
      NOW,
      WINDOW,
      undefined,
      forge,
    );
    expect(crash.class).toBe("needs-person");
    expect(crash.why).toContain("also conflicts with its base");
    expect(
      classifyLedger(stoppedLedger(7, 1), NOW, WINDOW, undefined, {
        head,
        mergeable: "MERGEABLE",
      }).why,
    ).not.toContain("conflicts");
  });

  it("keeps an unanswered liveness scan with a person even when the PR conflicts", () => {
    const ledger = stoppedLedger(7, DRIVE_EXIT.INDETERMINATE);
    ledger.driver.probe = {
      code: DRIVE_EXIT.INDETERMINATE,
      state: "LIVENESS_READ_FAILED",
      reason: "pid 123 (fixture-worker): environ read failed (EACCES)",
      failure: "read",
    };
    const forge = { head: "a".repeat(40), mergeable: "CONFLICTING" };
    expect(classifyLedger(ledger, NOW, WINDOW, undefined, forge)).toMatchObject(
      {
        class: "needs-person",
        why: expect.stringContaining(ledger.driver.probe.reason),
      },
    );
    expect(readsBaseHead(ledger, forge.mergeable)).toBe(false);
  });

  it("hands off a diagnosed CI failure and only re-drives a different head", () => {
    const head = "c".repeat(40);
    const ledger = stoppedLedger(7, 21);
    const action = {
      at: new Date(NOW).toISOString(),
      round: 3,
      action: "repair" as const,
      detail: `diagnosis: head ${head}: #42 — local validation skipped the failing gate`,
    };
    ledger.ciActions = [action];
    const classify = (sha: string) =>
      classifyLedger(ledger, NOW, WINDOW, undefined, {
        head: sha,
        mergeable: "MERGEABLE",
      });
    const placed = classify(head);
    expect(placed.class).toBe("needs-person");
    expect(placed.why).toContain("#42");
    expect(placed.why).toContain("local validation skipped the failing gate");
    expect(placed.stale).toBeUndefined();
    expect(classify("d".repeat(40)).class).toBe("stale");

    action.detail = `diagnose: head ${head}: CI-repair budget spent for gates`;
    expect(classify(head).class).toBe("needs-person");
    expect(classify(head).why).toContain("recorded no outcome");

    action.detail = `diagnose-skipped: head ${head}: the pass was not dispatched`;
    expect(classify(head).class).toBe("stale");
  });

  it("re-drives a check-runs listing cut short once per head, naming the pages it read", () => {
    const head = "c".repeat(40);
    const ledger = stoppedLedger(7, DRIVE_EXIT.CHECK_RUNS_UNREADABLE);
    ledger.events = [
      {
        at: new Date(NOW).toISOString(),
        round: 2,
        kind: "stop",
        cause: String(DRIVE_EXIT.CHECK_RUNS_UNREADABLE),
        listingPages: 14,
      },
    ];
    const placed = classifyLedger(ledger, NOW, WINDOW, undefined, {
      head,
      mergeable: "MERGEABLE",
    });
    expect(placed.class).toBe("stale");
    expect(placed.why).toContain("after 14 page(s)");
    expect(placed.stale).toMatchObject({
      change: `head ${head}, stopped ${DRIVE_EXIT.CHECK_RUNS_UNREADABLE}`,
      mechanicalStop: "check-runs",
    });
    expect(placed.stale?.tree?.actor).toBe(ledger.driver.actor);
  });

  it("binds a stall that left work to the tree it stalled in", () => {
    const ledger = stoppedLedger(7, 14);
    ledger.events = [
      {
        at: new Date(NOW).toISOString(),
        round: 3,
        kind: "stop",
        cause: "14",
        leftWork: true,
      },
    ];
    const placed = classifyLedger(ledger, NOW, WINDOW, undefined, {
      head: "c".repeat(40),
      mergeable: "MERGEABLE",
    });
    expect(placed.class).toBe("stale");
    expect(placed.stale?.tree?.actor).toBe(ledger.driver.actor);
    expect(placed.why).toContain("in the tree it stopped in");
    // Work left by an earlier stop is not this stall's.
    ledger.events = [
      {
        at: new Date(NOW).toISOString(),
        round: 2,
        kind: "stop",
        cause: "14",
        leftWork: true,
      },
      { at: new Date(NOW).toISOString(), round: 3, kind: "stop", cause: "1" },
    ];
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, {
        head: "c".repeat(40),
        mergeable: "MERGEABLE",
      }).stale?.tree,
    ).toBeUndefined();
  });

  it("hands a stall whose every pass's push failed to a person, naming why, instead of re-driving it", () => {
    const ledger = stoppedLedger(7, 14);
    const forge = { head: "c".repeat(40), mergeable: "MERGEABLE" };
    const reason =
      "guarded-push.ts exited 1 (pre-push-gate): the pre-push hook's gates refused the push — typecheck failed";
    const stall = (state: string, cause = "14") => ({
      at: new Date(NOW).toISOString(),
      round: 3,
      kind: "stop" as const,
      cause,
      leftWork: true,
      finish: { state, reason },
    });
    ledger.events = [stall("PUSH_FAILED")];
    ledger.lastCountedHead = forge.head;
    const pushed = classifyLedger(ledger, NOW, WINDOW, undefined, forge);
    expect(pushed.class).toBe("needs-person");
    expect(pushed.stale).toBeUndefined();
    expect(pushed.why).toContain("every stalled pass's push failed");
    expect(pushed.why).toContain("typecheck failed");
    expect(pushed.why).toContain("re-arm");
    // Even with no head known: it waits on a person, not on the forge.
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, {
        head: null,
        mergeable: null,
      }).class,
    ).toBe("needs-person");
    // An empty head is no head: unknown, like null.
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, {
        head: "",
        mergeable: null,
      }).class,
    ).toBe("needs-person");
    // A long reason keeps its start and its last line.
    ledger.events = [stall("PUSH_FAILED")];
    (ledger.events[0] as { finish: { reason: string } }).finish.reason =
      `guarded-push.ts exited 1 (pre-push-gate): ${"x".repeat(900)} FINAL-ERROR-LINE`;
    const longWhy = classifyLedger(ledger, NOW, WINDOW, undefined, forge).why;
    expect(longWhy).toContain("guarded-push.ts exited 1");
    expect(longWhy).toContain("FINAL-ERROR-LINE");
    ledger.events = [stall("PUSH_FAILED")];
    // A push to the pull request since the stall is what a person's fix looks like: it is re-driven once for that head.
    const moved = classifyLedger(ledger, NOW, WINDOW, undefined, {
      ...forge,
      head: "d".repeat(40),
    });
    expect(moved.class).toBe("stale");
    expect(moved.stale?.change).toContain("d".repeat(40));
    // A stall held by another finish, or a push failure an earlier stop recorded, is re-driven as before.
    ledger.events = [stall("CI_HOLD_WAIT")];
    expect(classifyLedger(ledger, NOW, WINDOW, undefined, forge).class).toBe(
      "stale",
    );
    ledger.events = [
      stall("PUSH_FAILED"),
      { at: new Date(NOW).toISOString(), round: 4, kind: "stop", cause: "14" },
    ];
    expect(classifyLedger(ledger, NOW, WINDOW, undefined, forge).class).toBe(
      "stale",
    );
  });

  it("names the CI hold deadlock and offers a re-arm on a fixed build", () => {
    const ledger = stoppedLedger(7, 14);
    const head = "c".repeat(40);
    ledger.lastCountedHead = head;
    ledger.events = [
      {
        at: new Date(NOW).toISOString(),
        round: 3,
        kind: "stop",
        cause: "14",
        finish: { state: "CI_HOLD_DEADLOCK", reason: "CI hold deadlock" },
      },
    ];
    const forge = { head, mergeable: "MERGEABLE" };
    const placed = classifyLedger(ledger, NOW, WINDOW, undefined, forge);
    expect(placed.class).toBe("needs-person");
    expect(placed.why).toContain("CI hold deadlock");
    expect(placed.why).toContain("Re-arm on a build with the fix");
    expect(placed.why).toContain("push the local commits");
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, {
        ...forge,
        head: "d".repeat(40),
      }).class,
    ).toBe("stale");
  });

  it("names how a stall's passes finished in the why the steward reads", () => {
    const ledger = stoppedLedger(7, 14);
    const forge = { head: "c".repeat(40), mergeable: "MERGEABLE" };
    ledger.events = [
      {
        at: new Date(NOW).toISOString(),
        round: 3,
        kind: "stop",
        cause: "14",
        reasons: {
          last: [
            { round: 3, state: "CI_HOLD_WAIT", reason: "ask @someone first" },
          ],
          missing: 2,
          passes: 3,
        },
      },
    ];
    const placed = classifyLedger(ledger, NOW, WINDOW, undefined, forge);
    expect(placed.class).toBe("stale");
    expect(placed.why).toContain(
      "how its passes finished: round 3 CI_HOLD_WAIT: ask @\u200Bsomeone first; 2 of 3 passes recorded no reason",
    );
    // A tally that does not read as one names nothing.
    (ledger.events[0] as { reasons: unknown }).reasons = { last: "x" };
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, forge).why,
    ).not.toContain("how its passes finished");
  });

  it("binds a stall whose stop never measured its tree, and frees one measured clean", () => {
    const ledger = stoppedLedger(7, 14);
    const forge = { head: "c".repeat(40), mergeable: "MERGEABLE" };
    const stall = (leftWork?: boolean) => ({
      at: new Date(NOW).toISOString(),
      round: 3,
      kind: "stop" as const,
      cause: "14",
      ...(leftWork === undefined ? {} : { leftWork }),
    });
    ledger.events = [stall()];
    const legacy = classifyLedger(ledger, NOW, WINDOW, undefined, forge);
    expect(legacy.stale?.tree?.actor).toBe(ledger.driver.actor);
    expect(legacy.why).toContain("never measured");
    ledger.events = [stall(false)];
    expect(
      classifyLedger(ledger, NOW, WINDOW, undefined, forge).stale?.tree,
    ).toBeUndefined();
  });

  it.each([
    ["a stall", DRIVE_EXIT.STALLED, undefined],
    ["a check-runs stop", DRIVE_EXIT.CHECK_RUNS_UNREADABLE, undefined],
    [
      "a probe-read stop",
      DRIVE_EXIT.INDETERMINATE,
      {
        state: "INDETERMINATE",
        code: DRIVE_EXIT.INDETERMINATE,
        failure: "read" as const,
      },
    ],
  ])(
    "offers no replacement tree for %s until it measured no work left",
    (_, exit, probe) => {
      const head = "c".repeat(40);
      const ledger = stoppedLedger(7, exit, { lastCountedHead: head });
      if (probe) Object.assign(ledger.driver, { probe });
      const offered = (leftWork?: boolean, cause = String(exit)) => {
        ledger.events = [
          {
            at: new Date(NOW).toISOString(),
            round: 3,
            kind: "stop",
            cause,
            ...(leftWork === undefined ? {} : { leftWork }),
          },
        ];
        return stopEvidence(ledger, { head, mergeable: "MERGEABLE" }, true)
          .replaceable;
      };
      expect(offered()).toBe(false);
      expect(offered(true)).toBe(false);
      expect(offered(false)).toBe(true);
      const earlier = String(DRIVE_EXIT.PR_CONFLICTING);
      expect(offered(undefined, earlier)).toBe(false);
      expect(offered(false, earlier)).toBe(false);
      ledger.events = [];
      expect(replaceable(ledger)).toBe(false);
    },
  );

  it("offers no replacement tree for a stop that recorded no head", () => {
    const head = "c".repeat(40);
    const exit = DRIVE_EXIT.PR_CONFLICTING;
    expect(replaceable(stoppedLedger(7, exit, { lastCountedHead: head }))).toBe(
      true,
    );
    expect(
      replaceable(
        stoppedLedger(7, exit, {
          lastCountedHead: "",
          attemptsHead: "",
          verifiedSha: "",
        }),
      ),
    ).toBe(false);
  });

  it("holds a globally recorded operator stop while its driver is still running", () => {
    const ledger = running(10);
    ledger.driver.personStop = {
      at: new Date(NOW).toISOString(),
      reason: "maintenance",
    };
    const placed = classifyLedger(ledger, NOW, WINDOW);
    expect(placed.class).toBe("stopped-by-person");
    expect(placed.why).toContain("stop requested by a person");
    expect(placed.why).toContain("driver still recorded running");
  });

  it("re-arms a park only once every parked item is answered", () => {
    expect(classOf(8, { answered: 2, waiting: [] })).toBe("re-armable");
    expect(classOf(8, { answered: 1, waiting: ["thread PRRT_a"] })).toBe(
      "parked",
    );
    expect(classOf(8, { unreadable: "thread PRRT_a" })).toBe("unplaced");
    expect(classOf(8)).toBe("unplaced");
  });

  it("reads a converged ledger beside its pull request's mergeability and head", () => {
    const verified = "a".repeat(40);
    const moved = "b".repeat(40);
    const converged = (
      forge: Parameters<typeof classifyLedger>[4],
      verifiedSha = verified,
    ) =>
      classifyLedger(
        stoppedLedger(7, 0, { verifiedSha }),
        NOW,
        WINDOW,
        undefined,
        forge,
      );

    // Its base merely moved past it: still mergeable at the verified head.
    expect(converged({ head: verified, mergeable: "MERGEABLE" }).class).toBe(
      "done",
    );
    const base = { oid: "c".repeat(40) };
    const conflict = { head: verified, mergeable: "CONFLICTING", base };
    expect(converged(conflict)).toEqual({
      class: "stale",
      why: "stopped 0 (converged), and now conflicting with its base: re-drive on any account, once for head aaaaaaa and base ccccccc",
      stale: {
        cause: "stopped 0 (converged), and now conflicting with its base",
        change: `head ${verified}, base ${base.oid}`,
        conflictStop: true,
      },
    });
    expect(
      converged({ head: verified, mergeable: "CONFLICTING" }),
    ).toMatchObject({
      class: "unplaced",
      forgeUndecided: true,
    });
    expect(converged({ head: moved, mergeable: "MERGEABLE" }).stale).toEqual({
      cause: "head bbbbbbb past the verified head aaaaaaa",
      change: `head ${moved}, mergeable`,
    });
    expect(converged({ ...conflict, head: moved }).stale?.change).toBe(
      `head ${moved}, base ${base.oid}`,
    );
    // A conflict needs no verified head; a moved head does.
    expect(converged(conflict, "").class).toBe("stale");
    expect(
      converged({ head: verified, mergeable: "MERGEABLE" }, "").class,
    ).toBe("unplaced");
  });

  it("cannot place a converged ledger while its pull request's mergeability or head is not known", () => {
    const verified = "a".repeat(40);
    const converged = (forge?: Parameters<typeof classifyLedger>[4]) =>
      classifyLedger(
        stoppedLedger(7, 0, { verifiedSha: verified }),
        NOW,
        WINDOW,
        undefined,
        forge,
      );
    const computing = converged({ head: "b".repeat(40), mergeable: "UNKNOWN" });
    expect(computing.class).toBe("unplaced");
    expect(computing.why).toContain(
      "the forge is still computing whether it conflicts with its base",
    );
    expect(converged({ head: verified, mergeable: null }).class).toBe(
      "unplaced",
    );
    expect(converged({ head: null, mergeable: "CONFLICTING" }).class).toBe(
      "unplaced",
    );
    expect(converged().class).toBe("unplaced");
    expect(computing.forgeUndecided).toBe(true);
    const ledger = stoppedLedger(7, DRIVE_EXIT.CONVERGED, { verifiedSha: "" });
    expect(
      rearmStopOf(ledger, 701, null, computing.forgeUndecided === true),
    ).toEqual({ comment: 701, generation: ledger.generation });
  });

  it("keeps an unverified converged ledger undecided while the forge is unreadable", () => {
    for (const mergeable of ["UNKNOWN", null]) {
      const unverified = classifyLedger(
        stoppedLedger(7, 0, { verifiedSha: "" }),
        NOW,
        WINDOW,
        undefined,
        { head: "b".repeat(40), mergeable },
      );
      expect(unverified.class).toBe("unplaced");
      expect(unverified.why).toContain("names no head the drive verified");
      expect(unverified.forgeUndecided).toBe(true);
    }
  });

  describe("a ledger that stopped 9", () => {
    const head = "a".repeat(40);
    const oid = "c".repeat(40);
    const stopped = (forge?: Parameters<typeof classifyLedger>[4]) =>
      classifyLedger(stoppedLedger(7, 9), NOW, WINDOW, undefined, forge);

    it("is stale whatever the forge reports, on the pair of its head and its base branch's head", () => {
      const change = `head ${head}, base ${oid}`;
      expect(
        stopped({ head, mergeable: "CONFLICTING", base: { oid } }),
      ).toEqual({
        class: "stale",
        why: "stopped on a conflict with its base, and still conflicting: re-drive on any account, once for head aaaaaaa and base ccccccc",
        stale: {
          cause: "stopped on a conflict with its base, and still conflicting",
          change,
          conflictStop: true,
        },
      });
      expect(stopped({ head, mergeable: "MERGEABLE", base: { oid } })).toEqual({
        class: "stale",
        why: "stopped on a conflict with its base, which the forge no longer reports: re-drive on any account, once for head aaaaaaa and base ccccccc",
        stale: {
          cause:
            "stopped on a conflict with its base, which the forge no longer reports",
          change,
          conflictStop: true,
        },
      });
    });

    it("is not placed while its mergeability, its head or its base branch's head is not known", () => {
      const base = { oid };
      expect(stopped({ head, mergeable: "UNKNOWN", base }).why).toContain(
        "the forge is still computing whether it conflicts with its base",
      );
      expect(stopped({ head, mergeable: null, base }).class).toBe("unplaced");
      expect(stopped({ head: null, mergeable: "CONFLICTING", base }).why).toBe(
        "stopped 9 (conflicting with its base), and the forge reports no head commit for it, so the change a re-drive would act on cannot be told",
      );
      expect(
        stopped({
          head,
          mergeable: "CONFLICTING",
          base: { unreadable: "gh api exited 1: Not Found" },
        }).why,
      ).toContain(
        "the head of its base branch does not read (gh api exited 1: Not Found)",
      );
      expect(stopped({ head, mergeable: "CONFLICTING" }).class).toBe(
        "unplaced",
      );
      expect(stopped().class).toBe("unplaced");
    });
  });

  describe("a parked ledger whose pull request conflicts", () => {
    const head = "a".repeat(40);
    const oid = "c".repeat(40);
    const waiting = { answered: 0, waiting: ["thread PRRT_a"] };
    const parked = (forge?: Parameters<typeof classifyLedger>[4]) =>
      classifyLedger(stoppedLedger(7, 8), NOW, WINDOW, waiting, forge);

    it("is stale, a conflict to re-drive once for its head, whatever its base branch's head", () => {
      const cause =
        "parked waiting on thread PRRT_a, and conflicting with its base";
      const expected = {
        class: "stale",
        why: `${cause}: re-drive on any account, once for head aaaaaaa`,
        stale: {
          cause,
          change: `head ${head}, parked on a conflict`,
          conflictStop: true as const,
        },
      } satisfies Classified;
      expect(parked({ head, mergeable: "CONFLICTING", base: { oid } })).toEqual(
        {
          ...expected,
          stale: { ...expected.stale, earlier: [`head ${head}, base ${oid}`] },
        },
      );
      // A move of its base alone is no new change.
      expect(
        parked({
          head,
          mergeable: "CONFLICTING",
          base: { oid: "d".repeat(40) },
        }).stale?.change,
      ).toBe(expected.stale.change);
      expect(parked({ head, mergeable: "CONFLICTING" }).class).toBe("unplaced");
    });

    it("stays parked while the forge does not report a conflict", () => {
      expect(parked({ head, mergeable: "MERGEABLE" }).class).toBe("parked");
      expect(parked({ head, mergeable: "UNKNOWN" }).class).toBe("parked");
      expect(parked().class).toBe("parked");
    });

    it("is not placed while the head a re-drive would act on cannot be told", () => {
      expect(
        parked({ head: null, mergeable: "CONFLICTING", base: { oid } }).why,
      ).toBe(
        "stopped 8 (parked), waiting on thread PRRT_a, and conflicting with its base, but the forge reports no head commit for it, so the change a re-drive would act on cannot be told",
      );
      expect(
        parked({ head: null, mergeable: "CONFLICTING", base: { oid } }).class,
      ).toBe("unplaced");
    });

    it("is not placed while the base head for a conflicting re-drive cannot be told", () => {
      expect(parked({ head, mergeable: "CONFLICTING" }).why).toContain(
        "the head of its base branch does not read",
      );
      expect(parked({ head, mergeable: "CONFLICTING" }).class).toBe("unplaced");
    });

    for (const key of ["round-ceiling", "divergence-stop"])
      describe(`waiting on the ${key} circuit park`, () => {
        const circuit = (
          forge: Parameters<typeof classifyLedger>[4],
          reading: Parameters<typeof classifyLedger>[3] = {
            answered: 0,
            waiting: [`finding ${key}`],
            parks: [{ key, kind: "finding", lines: [] }],
          },
        ) => classifyLedger(stoppedLedger(7, 8), NOW, WINDOW, reading, forge);

        it("is parked, not a conflict to re-drive, while its pull request conflicts", () => {
          expect(
            circuit({ head, mergeable: "CONFLICTING", base: { oid } }),
          ).toEqual({
            class: "parked",
            why: `stopped 8 (parked), waiting on finding ${key}: a person answers the ${key} park, and nothing re-drives it before then; its pull request conflicts with its base, which the drive settles once the ${key} park is answered`,
          });
        });

        it("is still parked at a new base head or a new head", () => {
          for (const forge of [
            { head, mergeable: "CONFLICTING", base: { oid: "d".repeat(40) } },
            { head: "e".repeat(40), mergeable: "CONFLICTING", base: { oid } },
          ])
            expect(circuit(forge).class).toBe("parked");
        });

        it("is parked beside an ordinary park, read from its words alone", () => {
          expect(
            circuit(
              { head, mergeable: "CONFLICTING", base: { oid } },
              { answered: 0, waiting: ["thread PRRT_a", `finding ${key}`] },
            ).class,
          ).toBe("parked");
        });
      });

    it("re-arms an answered park whatever its mergeability", () => {
      expect(
        classifyLedger(
          stoppedLedger(7, 8),
          NOW,
          WINDOW,
          { answered: 1, waiting: [] },
          { head, mergeable: "CONFLICTING", base: { oid } },
        ).class,
      ).toBe("re-armable");
    });
  });

  it("cannot place a running driver whose heartbeat does not read", () => {
    const ledger = running(1);
    ledger.driver.heartbeat = "yesterday";
    expect(classifyLedger(ledger, NOW, WINDOW).class).toBe("unplaced");
  });
});
