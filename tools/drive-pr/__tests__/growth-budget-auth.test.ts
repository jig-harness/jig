/**
 * growth-budget-auth.test.ts — authorization and policy-readability boundaries
 * for the each-round `pull_requests.size_budget` recheck.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sizeBudgetConvergenceBlock,
  sizeBudgetStatus,
  type SizeBudgetAck,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/growth.ts";
import { sizeBudgetSetting } from "../../../packages/harness/src/skills/drive-pr/lib/status/growth-config.ts";
import {
  latestSizeBudgetAck,
  sizeBudgetKey,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/budget-decision.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { gitCleanEnv } from "./drive-pr-harness.ts";

describe("size budget — authorization and unreadable policy", () => {
  it("lets explicit human authorization clear an unresolved over-budget head while keeping narrow and free-form answers from converging", () => {
    const head = "a".repeat(40);
    const nextHead = "b".repeat(40);
    const ack = (
      option: SizeBudgetAck["option"],
      overrides?: Partial<SizeBudgetAck>,
    ): SizeBudgetAck => ({
      option,
      round: 1,
      head,
      changedLines: 250,
      budget: 200,
      at: "2026-01-02T15:00:00Z",
      ...overrides,
    });

    const deferred = sizeBudgetStatus(200, null, 250, {
      head,
      ack: ack("defer"),
    });
    expect(deferred?.action).toBe("none");
    expect(deferred?.authorized?.option).toBe("defer");
    expect(deferred && sizeBudgetConvergenceBlock(deferred)).toBeNull();

    // Growing further or tightening the budget re-arms unresolved.
    const grewPastDefer = sizeBudgetStatus(200, null, 251, {
      head: nextHead,
      ack: ack("defer"),
    });
    expect(grewPastDefer?.action).toBe("unresolved");
    expect(grewPastDefer?.authorized).toBeNull();
    expect(grewPastDefer && sizeBudgetConvergenceBlock(grewPastDefer)).toBe(
      "indeterminate",
    );

    const tightened = sizeBudgetStatus(190, null, 250, {
      head,
      ack: ack("defer"),
    });
    expect(tightened?.action).toBe("unresolved");
    expect(tightened?.authorized).toBeNull();

    const continued = sizeBudgetStatus(200, null, 250, {
      head,
      ack: ack("continue"),
    });
    expect(continued?.action).toBe("none");
    expect(continued && sizeBudgetConvergenceBlock(continued)).toBeNull();
    const continuedNext = sizeBudgetStatus(200, null, 250, {
      head: nextHead,
      ack: ack("continue"),
    });
    expect(continuedNext?.action).toBe("unresolved");

    const narrowed = sizeBudgetStatus(200, null, 250, {
      head,
      ack: ack("narrow"),
    });
    expect(narrowed?.action).toBe("none");
    expect(narrowed && sizeBudgetConvergenceBlock(narrowed)).toBe(
      "round-ready",
    );

    const freeForm = sizeBudgetStatus(200, null, 250, {
      head,
      ack: ack("other"),
    });
    expect(freeForm?.action).toBe("none");
    expect(freeForm && sizeBudgetConvergenceBlock(freeForm)).toBe(
      "round-ready",
    );
  });

  it("carries a free-form size-budget answer to a pass without authorizing convergence", () => {
    const head = "a".repeat(40);
    const nextHead = "b".repeat(40);
    const ack = latestSizeBudgetAck([
      {
        key: sizeBudgetKey(1),
        kind: "finding",
        outcome: "answered",
        parkedAt: "2026-01-02T14:00:00Z",
        reason: `Pull request #42 crossed pull_requests.size_budget at ${head} in round 1: 250 changed lines against a budget of 200 (50 over); how should the drive go on?`,
        resolvedAt: "2026-01-02T15:00:00Z",
        answeredAt: "2026-01-02T15:00:00Z",
        answers: [
          {
            author: "maintainer",
            at: "2026-01-02T15:00:00Z",
            url: "https://example.invalid/comment/1",
          },
        ],
      },
    ]);
    expect(ack?.option).toBe("other");

    const sameHead = sizeBudgetStatus(200, 100, 250, { head, ack });
    expect(sameHead?.action).toBe("none");
    expect(sameHead?.authorized?.option).toBe("other");
    expect(sameHead && sizeBudgetConvergenceBlock(sameHead)).toBe(
      "round-ready",
    );

    const movedHead = sizeBudgetStatus(200, 100, 250, { head: nextHead, ack });
    expect(movedHead?.action).toBe("return-under-or-park");
    expect(movedHead?.authorized).toBeNull();
    expect(movedHead && sizeBudgetConvergenceBlock(movedHead)).toBe(
      "round-ready",
    );
  });

  it("distinguishes an unreadable base policy from an invalid size_budget", () => {
    const unreadable = sizeBudgetSetting({
      DRIVE_PR_TARGET: "999",
      DRIVE_PR_POLICY_BASE: "",
    });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) {
      expect(unreadable.failure.code).toBe("policy-unreadable");
    }

    const repo = mkdtempSync(join(tmpdir(), "growth-invalid-budget-"));
    try {
      const overlayPath = join(repo, "jig.yaml");
      writeFileSync(overlayPath, "pull_requests:\n  size_budget: 0\n");
      const modulePath = join(
        import.meta.dir,
        "../../../packages/harness/src/skills/drive-pr/lib/status/growth-config.ts",
      );
      const r = spawnSync(
        process.execPath,
        [
          "-e",
          `import { sizeBudgetSetting } from ${JSON.stringify(modulePath)}; console.log(JSON.stringify(sizeBudgetSetting()));`,
        ],
        {
          cwd: repo,
          env: { ...gitCleanEnv(), JIG_OVERLAY: overlayPath },
          encoding: "utf8",
        },
      );
      expectSpawnExit(
        { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
        0,
      );
      const invalid = JSON.parse(r.stdout) as ReturnType<
        typeof sizeBudgetSetting
      >;
      expect(invalid.ok).toBe(false);
      if (!invalid.ok) {
        expect(invalid.failure.code).toBe("size-budget-invalid");
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
