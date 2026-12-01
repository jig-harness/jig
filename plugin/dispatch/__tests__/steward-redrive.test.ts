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

  test("refuses a second head and records reflection for a fourth weekly redrive", async () => {
    const root = mkdtempSync(join(tmpdir(), "steward-redrive-"));
    const repo = "example/repo";
    const now = 1_800_000_000_000;
    try {
      const reserve = (run: string, pr: number, change: string) => {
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

      expect(reserve("first", 1, "head-one")).toBe("reserved");
      expect(stewardRedroveHead(repo, 1, "head-one", root)).toBe(true);
      expect(reserve("same-head", 1, "head-one")).toBe("head");

      expect(reserve("second", 2, "head-two")).toBe("reserved");
      expect(reserve("third", 3, "head-three")).toBe("reserved");
      expect(reserve("fourth", 4, "head-four")).toBe("cap");
      expect(stewardRecurrences(stateDb(root), repo, now)).toContainEqual({
        repo,
        stage: "steward",
        class: "redrive-weekly-cap",
        rows: 1,
        nights: [],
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
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
