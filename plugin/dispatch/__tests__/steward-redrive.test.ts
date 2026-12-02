import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReflection } from "../../skills/reflect/scripts/lib/settings.ts";
import { routeRecurrences } from "../lib/reflection-route.ts";
import {
  passedFailingCheck,
  reserveStewardRedrive,
  stewardRedroveHead,
} from "../lib/steward-redrive.ts";
import { recheckedClaimer } from "../lib/steward-recovery.ts";
import { stewardRecurrences } from "../lib/steward-recurring.ts";
import {
  keepStewardRun,
  stewardRecords,
  submitStewardRecords,
  type StewardDigest,
} from "../lib/steward.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { fakeStore } from "./reflection-fixtures.ts";

describe("the steward's flake redrive guard", () => {
  test("refuses a history with no passing run", () => {
    expect(
      passedFailingCheck({
        truncated: false,
        failing: [
          {
            name: "test",
            head: [{ conclusion: "failure" }],
            base: [{ conclusion: "failure" }],
          },
        ],
      }),
    ).toBe(false);
  });

  test("accepts a failed job that passed on the base or another head run", () => {
    expect(
      passedFailingCheck({
        truncated: false,
        failing: [
          {
            name: "test",
            head: [{ conclusion: "failure" }, { conclusion: "success" }],
            base: [],
          },
        ],
      }),
    ).toBe(true);
    expect(
      passedFailingCheck({
        truncated: false,
        failing: [
          {
            name: "test",
            head: [{ conclusion: "failure" }],
            base: [{ conclusion: "success" }],
          },
        ],
      }),
    ).toBe(true);
  });

  test("needs positive evidence for every check that contributed to the stop", () => {
    const recovered = {
      name: "a",
      head: [
        { conclusion: "failure", at: "2026-01-01T00:00:00.000Z" },
        { conclusion: "success", at: "2026-01-01T02:00:00.000Z" },
      ],
      base: [],
    };
    const unanswered = {
      name: "b",
      head: [{ conclusion: "failure", at: "2026-01-01T00:00:00.000Z" }],
      base: [],
    };
    expect(
      passedFailingCheck(
        { truncated: false, failing: [], failures: [recovered, unanswered] },
        "2026-01-01T01:00:00.000Z",
      ),
    ).toBe(false);
    expect(
      passedFailingCheck(
        { truncated: false, failing: [], failures: [recovered] },
        "2026-01-01T01:00:00.000Z",
      ),
    ).toBe(true);
  });

  test("refuses a truncated history", () => {
    expect(
      passedFailingCheck({
        truncated: true,
        failing: [
          {
            name: "test",
            head: [{ conclusion: "failure" }, { conclusion: "success" }],
            base: [],
          },
        ],
      }),
    ).toBe(false);
  });

  /** A steward run whose digest names `pr` stopped at `change`, and its redrive proposal's reservation at `now`. */
  const reserver = (root: string) => {
    let runs = 0;
    return (
      repo: string,
      pr: number,
      change: string,
      now: number,
    ): ReturnType<typeof reserveStewardRedrive> => {
      const run = `run-${++runs}`;
      const digest: StewardDigest = {
        version: 1,
        repo,
        drives: [{ number: pr, stewardRedrive: { change } }] as never,
        needs: [],
        queue: [],
        passes: [],
        failures: [],
        load: null,
      };
      keepStewardRun(run, digest, now, root);
      expect(
        submitStewardRecords(
          run,
          [
            {
              kind: "redrive",
              target: `PR #${pr}`,
              class: "flake",
              reason: "The CI check passed on this head.",
            },
          ],
          root,
        ).ok,
      ).toBe(true);
      const record = stewardRecords(repo, root).at(-1);
      expect(record).toBeDefined();
      if (!record) throw new Error("the redrive record was not kept");
      return reserveStewardRedrive(record.id, repo, pr, change, now, root);
    };
  };
  const stopAt = (sha: string) => `head ${sha.repeat(40)}, stopped 21`;

  test("refuses a second head and records reflection for a fourth weekly redrive", async () => {
    const root = mkdtempSync(join(tmpdir(), "steward-redrive-"));
    const repo = "example/repo";
    const now = 1_800_000_000_000;
    try {
      const reserve = reserver(root);
      expect(reserve(repo, 1, stopAt("1"), now)).toBe("reserved");
      expect(stewardRedroveHead(repo, 1, stopAt("1"), root)).toBe(true);
      expect(reserve(repo, 1, stopAt("1"), now)).toBe("head");

      expect(reserve(repo, 2, stopAt("2"), now)).toBe("reserved");
      expect(reserve(repo, 3, stopAt("3"), now)).toBe("reserved");
      expect(reserve(repo, 4, stopAt("4"), now)).toBe("cap");
      expect(stewardRecurrences(stateDb(root), repo, now)).toContainEqual({
        repo,
        stage: "steward",
        class: "redrive-weekly-cap",
        rows: 1,
        nights: [],
        capped: [{ target: "PR #4", head: stopAt("4") }],
      });
      const store = fakeStore(root);
      const reflection = parseReflection(
        { store: "command", command: store.command, timeout_sec: 2 },
        root,
      );
      const report = await routeRecurrences(
        [
          {
            slug: repo,
            path: root,
            reflection: { ok: true, value: reflection },
            owner: true,
          },
        ],
        { apply: true, nowMs: now, timeZone: "UTC", root },
      );
      expect(
        report?.recorded.map(({ repo, stage, class: kind, week }) => ({
          repo,
          stage,
          class: kind,
          week,
        })),
      ).toContainEqual({
        repo,
        stage: "steward",
        class: "redrive-weekly-cap",
        week: "2027-W02",
      });
      expect(store.events()).toHaveLength(1);
      expect(store.events()[0]?.description).toContain(
        `The proposals refused: PR #4 at head ${"4".repeat(40)}.`,
      );
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keys the once-per-head guard by pull request and head, and the weekly cap by repository and week", () => {
    const root = mkdtempSync(join(tmpdir(), "steward-redrive-"));
    const repo = "example/repo";
    const other = "example/other";
    const now = 1_800_000_000_000;
    try {
      const reserve = reserver(root);
      expect(reserve(repo, 1, stopAt("a"), now)).toBe("reserved");
      // A new head on the same pull request is another head.
      expect(reserve(repo, 1, stopAt("b"), now)).toBe("reserved");
      // The same change on another pull request is that pull request's own.
      expect(reserve(repo, 2, stopAt("a"), now)).toBe("reserved");
      expect(reserve(repo, 3, stopAt("c"), now)).toBe("cap");
      // Another repository's allowance is its own.
      expect(reserve(other, 3, stopAt("c"), now)).toBe("reserved");
      // A week after the first reservation, the capped repository has room again.
      expect(reserve(repo, 4, stopAt("d"), now + 7 * 86_400_000 - 1)).toBe(
        "cap",
      );
      expect(reserve(repo, 4, stopAt("d"), now + 7 * 86_400_000 + 1)).toBe(
        "reserved",
      );
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the redrive's last check", () => {
  const redrive = { steward: { kind: "redrive", id: "s" } } as never;
  const record = {} as never;
  function claimer() {
    const released: number[] = [];
    return {
      released,
      claimer: {
        claim: async () => ({ claim: 7 }),
        release: async (_r: unknown, n: number) => {
          released.push(n);
        },
      } as never,
    };
  }

  test("runs after the claim and gives the claim back when the pull request moved", async () => {
    const { released, claimer: c } = claimer();
    const wrapped = recheckedClaimer(redrive, {
      claimer: c,
      recheck: async () => "a hold arrived",
    });
    expect(await wrapped?.claim(record)).toEqual({ refused: "a hold arrived" });
    expect(released).toEqual([7]);
  });

  test("gives the claim back when the check itself fails", async () => {
    const { released, claimer: c } = claimer();
    const wrapped = recheckedClaimer(redrive, {
      claimer: c,
      recheck: async () => {
        throw new Error("forge unreachable");
      },
    });
    const taken = await wrapped?.claim(record);
    expect(taken).toEqual({
      refused: "the last check of the pull request failed: forge unreachable",
    });
    expect(released).toEqual([7]);
  });

  test("keeps the claim when nothing moved", async () => {
    const { released, claimer: c } = claimer();
    const wrapped = recheckedClaimer(redrive, {
      claimer: c,
      recheck: async () => null,
    });
    expect(await wrapped?.claim(record)).toEqual({ claim: 7 });
    expect(released).toEqual([]);
  });
});
