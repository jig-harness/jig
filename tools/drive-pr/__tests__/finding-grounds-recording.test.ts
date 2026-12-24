/**
 * Recording a finding's grounds changes no outcome, ladder verdict, park,
 * exit code or live ledger evidence, whatever the finding's disposition.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readFindingGrounds,
  unreadableGrounds,
} from "../../../plugin/shared/drive/finding-grounds.ts";
import { emptyReport } from "../../../packages/harness/src/skills/drive-pr/lib/status/status-report.ts";
import { roundObservation } from "../../../packages/harness/src/skills/drive-pr/lib/status/round-observation.ts";
import { roundEvidence } from "../../../packages/harness/src/skills/drive-pr/lib/status/round-evidence.ts";
import type { RoundRecord } from "../../../packages/harness/src/skills/drive-pr/lib/state/round-records.ts";
import { computeLoopMetrics } from "../../../packages/harness/src/skills/drive-pr/lib/metrics.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { structuralChurn } from "../../../packages/harness/src/skills/drive-pr/lib/state/churn.ts";
import {
  ledgerFromState,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import type {
  LadderConfig,
  LoadResult,
} from "../../../packages/harness/src/shared/review-threads/ladder.ts";
import { ladderGrounds } from "../../../packages/harness/src/skills/resolve-review-comments/triage-ladder.ts";
import {
  REVIEW_SCRIPTS,
  SHA,
  AT,
  ALL_FOUR,
  NONE,
  REJECTED_SAMPLE,
  state,
  withStateDir,
} from "./finding-grounds-fixture.ts";

/** Path padding that puts the ledger of the cut-boundary fixture just under the limit. */
const PATH_PAD = 167;

describe("recording grounds changes no outcome, ladder verdict, park or exit code", () => {
  it("records the pass's judgment of a finding it did not accept", async () => {
    await withStateDir(async (dir) => {
      expectSpawnExit(
        await state(dir, ["bump-round", "999", "--head", SHA]),
        0,
      );
      const record = (value: unknown) =>
        state(dir, ["record-grounds", "999"], JSON.stringify(value));
      const verdicts = async () =>
        JSON.parse((await state(dir, ["get", "999"])).stdout).ladderVerdicts;
      const rejected = { key: "rejected", severity: "high", grounds: "absent" };
      expectSpawnExit(await record(rejected), 0);
      const observed = {
        key: "rejected",
        stance: "declined",
        observed: true,
        round: 1,
        severity: "high",
        passGrounds: "absent",
      };
      expect(await verdicts()).toEqual([observed]);
      // An observation never admits an accepted hold.
      const hold = await state(dir, [
        "hold",
        "999",
        "--key",
        "rejected",
        "--kind",
        "thread",
        "--outcome",
        "accepted",
        "--comment-url",
        "https://github.com/o/r/pull/999#discussion_r1",
      ]);
      expectSpawnExit(hold, 2);
      expect(hold.stderr).toContain("no accepted decline-ladder verdict");

      // A verdict the ladder gave keeps its stance and round.
      const accepted = { key: "accepted", stance: "accepted", round: 1 };
      expectSpawnExit(
        await state(dir, ["record-ladder", "999"], JSON.stringify(accepted)),
        0,
      );
      expectSpawnExit(
        await record({ key: "accepted", severity: "high", grounds: "present" }),
        0,
      );
      expect(await verdicts()).toEqual([
        observed,
        { ...accepted, severity: "high", passGrounds: "present" },
      ]);

      for (const bad of [
        { ...rejected, severity: "medium" },
        { ...rejected, grounds: "maybe" },
        { ...rejected, key: "" },
        { ...rejected, stance: "accepted" },
      ])
        expectSpawnExit(await record(bad), 2);

      const m = computeLoopMetrics(
        {
          ...REJECTED_SAMPLE,
          threads: REJECTED_SAMPLE.threads.map((t) => ({
            ...t,
            threadId: "rejected",
          })),
        },
        null,
        new Set(),
        null,
        { ladderVerdicts: await verdicts() },
      );
      expect(m.grounds.byAuthor["bot-app"]).toMatchObject({
        severe: 1,
        absent: 1,
        passJudged: 1,
      });
      expect(m.grounds.replay.ladder).toMatchObject({
        unattributed: 1,
        wouldDecline: 0,
      });
    });
  });

  it("starts an observation of its own for a finding judged in an earlier round", async () => {
    await withStateDir(async (dir) => {
      await state(dir, ["bump-round", "999", "--head", SHA]);
      const accepted = {
        key: "t",
        stance: "accepted",
        round: 1,
        severity: "high",
        passGrounds: "absent",
        loweredStance: "declined",
      };
      expectSpawnExit(
        await state(dir, ["record-ladder", "999"], JSON.stringify(accepted)),
        0,
      );
      await state(dir, ["bump-round", "999", "--head", "b".repeat(40)]);
      expectSpawnExit(
        await state(
          dir,
          ["record-grounds", "999"],
          JSON.stringify({ key: "t", severity: "high", grounds: "absent" }),
        ),
        0,
      );
      // Round 1's stance and comparison do not describe round 2's judgment.
      expect(
        JSON.parse((await state(dir, ["get", "999"])).stdout).ladderVerdicts,
      ).toEqual([
        {
          key: "t",
          stance: "declined",
          observed: true,
          round: 2,
          severity: "high",
          passGrounds: "absent",
        },
      ]);
    });
  });

  it("leaves the churn brake's evidence and the ledger's cut as they are without it", async () => {
    // Four rounds of 40 paths, sized so that a few bytes more per round push
    // the ledger over the forge's 65,536-byte limit.
    const capture = (withGrounds: boolean) =>
      withStateDir(async (dir) => {
        for (const round of [1, 2, 3, 4]) {
          const head = String(round).repeat(40);
          expectSpawnExit(
            await state(dir, ["bump-round", "999", "--head", head]),
            0,
          );
          const paths = Array.from(
            { length: 40 },
            (_, i) =>
              `src/${"p".repeat(PATH_PAD + (i === 0 ? 9 : 0))}${String(i).padStart(2, "0")}.ts`,
          );
          const evidence = roundEvidence(
            [],
            [{ path: "src/a.ts", severity: "high", text: NONE }],
          );
          expectSpawnExit(
            await state(
              dir,
              ["record-paths", "999", "--stdin-json"],
              JSON.stringify({
                paths,
                severe: evidence.severe,
                blobs: Object.fromEntries(paths.map((p) => [p, head])),
                evidence: roundObservation({
                  ...emptyReport(),
                  apiHead: head,
                  roundGrounds: withGrounds ? evidence.grounds : null,
                }),
              }),
            ),
            0,
          );
        }
        const stored = JSON.parse(
          (await state(dir, ["get", "999"])).stdout,
        ) as DriveState;
        const built = ledgerFromState(stored, {
          generation: 1,
          driver: {
            actor: "wt-aaaaaaaaaaaaaaaa",
            clone: "clone-a",
            heartbeat: AT,
            state: "running",
          },
          narrative: [],
          claims: [],
        });
        const plain = { ...built };
        delete plain.roundRecords;
        const rendered = renderLedger(plain);
        if ("error" in rendered) throw new Error(rendered.error);
        const whole = renderLedger(built);
        if ("error" in whole) throw new Error(whole.error);
        const seeded = seedFromLedger(freshState(999), whole.ledger);
        if ("error" in seeded) throw new Error(seeded.error);
        return {
          bytes: Buffer.byteLength(rendered.body, "utf8"),
          roundPaths: whole.ledger.roundPaths,
          lost: seeded.state.churnEvidenceLost,
          brake: structuralChurn(stored, { rounds: 4 }),
        };
      });
    const [off, on] = await Promise.all([capture(false), capture(true)]);
    // The fixture sits right under the limit, so any added byte is seen.
    expect(off.bytes).toBeGreaterThan(65_536 - 84);
    expect(off.bytes).toBeLessThanOrEqual(65_536);
    expect(off.roundPaths).toHaveLength(4);
    expect(on).toEqual(off);
    expect(on.lost).not.toBe(true);
  }, 30_000);

  it("parks a same-file streak at the same round with the recording on", async () => {
    const parkedAt = (severity: string, withGrounds: boolean) =>
      withStateDir(async (dir) => {
        const evidence = roundEvidence(
          [],
          [{ path: "a.ts", severity, text: NONE }],
        );
        const trips: unknown[] = [];
        for (const round of [1, 2, 3, 4]) {
          const head = String(round).repeat(40);
          await state(dir, ["bump-round", "999", "--head", head]);
          expectSpawnExit(
            await state(
              dir,
              ["record-paths", "999", "--stdin-json"],
              JSON.stringify({
                paths: evidence.paths,
                severe: evidence.severe,
                blobs: { "a.ts": head },
                evidence: roundObservation({
                  ...emptyReport(),
                  apiHead: head,
                  roundGrounds: withGrounds ? evidence.grounds : null,
                }),
              }),
            ),
            0,
          );
          trips.push(
            structuralChurn(
              JSON.parse((await state(dir, ["get", "999"])).stdout),
              { rounds: 4 },
            ),
          );
        }
        return trips;
      });
    for (const severity of ["medium", "high"]) {
      const [off, on] = await Promise.all([
        parkedAt(severity, false),
        parkedAt(severity, true),
      ]);
      expect(on).toEqual(off);
      expect(off.slice(0, 3)).toEqual([null, null, null]);
      expect(off[3] === null).toBe(severity === "high");
    }
  }, 30_000);

  it("records the comparison without changing the keyed ladder verdict or exit", async () => {
    await withStateDir(async (dir) => {
      for (const head of ["a", "b", "c", "d"])
        expectSpawnExit(
          await state(dir, ["bump-round", "999", "--head", head.repeat(40)]),
          0,
        );
      const configPath = join(dir, "review-triage.yaml");
      writeFileSync(
        configPath,
        `version: 1
severity_order: [low, medium, high, blocker]
categories: [correctness, style]
fail_open:
  inert_when_unknown: [severity]
bands:
  - id: base
    from_round: 1
    through_round: 3
    minimal_diff: false
    accept_if:
      unconditional: true
  - id: strict
    from_round: 4
    through_round: null
    minimal_diff: true
    accept_if:
      min_severity: high
reply:
  marker: "test ladder"
  wont_fix: >-
    **wont-fix** — {marker} band {band} round {round} sev {severity} cat
    {category} tier {tier} clauses {clauses}

    <!-- {marker} -->
  deferred: >-
    **deferred** — {marker} band {band} round {round}

    <!-- {marker} -->
`,
      );
      const textPath = join(dir, "finding.txt");
      writeFileSync(textPath, ALL_FOUR);
      const base = [
        "--pr",
        "999",
        "--key",
        "thread-1",
        "--severity",
        "high",
        "--tier",
        "2",
        "--category",
        "correctness",
        "--self-inflicted",
        "false",
        "--config",
        configPath,
      ];
      const run = (extra: string[]) => {
        const r = spawnSync(
          process.execPath,
          [join(REVIEW_SCRIPTS, "triage-ladder.ts"), ...base, ...extra],
          {
            encoding: "utf8",
            env: { ...process.env, DRIVE_PR_STATE_DIR: dir },
          },
        );
        return { code: r.status, stdout: r.stdout, stderr: r.stderr };
      };
      const off = run([]);
      const present = run(["--grounds", "present"]);
      const text = run(["--finding-text", textPath]);
      expect(
        JSON.parse((await state(dir, ["get", "999"])).stdout).ladderVerdicts[0]
          .grounds,
      ).toEqual(readFindingGrounds(ALL_FOUR));
      const absent = run(["--grounds", "absent"]);
      expect(off.code).toBe(0);
      expect(present).toEqual({ ...off, stderr: present.stderr });
      expect(absent).toEqual({ ...off, stderr: absent.stderr });
      expect(text).toEqual({ ...off, stderr: text.stderr });
      expect(JSON.parse(off.stdout).stance).toBe("accepted");
      const stored = JSON.parse((await state(dir, ["get", "999"])).stdout);
      expect(stored.ladderVerdicts).toEqual([
        {
          key: "thread-1",
          severity: "high",
          round: 4,
          stance: "accepted",
          passGrounds: "absent",
          loweredStance: "declined",
        },
      ]);
    });
  });

  it("keeps record-paths's exit code and every other stored field identical", async () => {
    const capture = (withGrounds: boolean) =>
      withStateDir(async (dir) => {
        expect(
          (await state(dir, ["bump-round", "999", "--head", SHA])).stdout,
        ).toBe("1");
        const observed = roundObservation({
          ...emptyReport(),
          apiHead: SHA,
          ...(withGrounds
            ? {
                roundGrounds: [
                  {
                    severity: "high" as const,
                    ...readFindingGrounds(ALL_FOUR),
                  },
                ],
              }
            : {}),
        });
        const r = await state(
          dir,
          ["record-paths", "999", "--stdin-json"],
          JSON.stringify({
            paths: ["src/app.ts"],
            severe: true,
            evidence: observed,
          }),
        );
        const stored = JSON.parse(
          (await state(dir, ["get", "999"])).stdout,
        ) as {
          roundRecords?: RoundRecord[];
        };
        const escalation = await state(dir, ["escalation-due", "999"]);
        const entry = stored.roundRecords?.[0];
        if (entry === undefined) throw new Error("no round record");
        const { grounds: _g, at: _at, ...withoutGrounds } = entry;
        return {
          exit: r.exitCode,
          escalation: escalation.stdout,
          escalationExit: escalation.exitCode,
          record: withoutGrounds,
          hasGrounds: entry.grounds !== undefined,
        };
      });
    const off = await capture(false);
    const on = await capture(true);
    expect(on.exit).toBe(0);
    expect(off.exit).toBe(on.exit);
    expect(on.escalation).toBe(off.escalation);
    expect(on.escalationExit).toBe(off.escalationExit);
    expect(on.record).toEqual(off.record);
    expect(off.hasGrounds).toBe(false);
    expect(on.hasGrounds).toBe(true);
  });

  const input = {
    round: 7,
    severity: "high",
    category: "correctness",
    tier: 3,
    selfInflicted: false,
  };
  const withoutPolicy: LoadResult = {
    config: null,
    anomaly: "unreadable",
    configLabel: "test",
  };

  it("reads a finding-text file only when it is a bounded regular file", () => {
    const dir = mkdtempSync(join(tmpdir(), "finding-text-"));
    try {
      const small = join(dir, "small.md");
      writeFileSync(small, ALL_FOUR);
      expect(
        ladderGrounds(input, withoutPolicy, false, small, "").grounds,
      ).toEqual(readFindingGrounds(ALL_FOUR));
      const large = join(dir, "large.md");
      writeFileSync(large, `${ALL_FOUR}\n${"x".repeat(300 * 1024)}`);
      expect(
        ladderGrounds(input, withoutPolicy, false, large, "").grounds,
      ).toEqual(unreadableGrounds());
      expect(
        ladderGrounds(input, withoutPolicy, false, dir, "").grounds,
      ).toEqual(unreadableGrounds());
      const fifo = join(dir, "pipe");
      const made = spawnSync("mkfifo", [fifo]);
      if (made.status === 0)
        expect(
          ladderGrounds(input, withoutPolicy, false, fifo, "").grounds,
        ).toEqual(unreadableGrounds());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records the pass's aggregate judgment without inventing four absent grounds", () => {
    expect(ladderGrounds(input, withoutPolicy, false, "", "absent")).toEqual({
      passGrounds: "absent",
    });
    expect(ladderGrounds(input, withoutPolicy, false, "", "")).toEqual({
      grounds: unreadableGrounds(),
    });
    expect(
      ladderGrounds(
        { ...input, severity: "medium" },
        withoutPolicy,
        false,
        "",
        "present",
      ),
    ).toEqual({});
  });

  it("compares the real stance including the self-inflicted clause", () => {
    const config: LadderConfig = {
      severityOrder: ["low", "medium", "high", "blocker"],
      severityMapping: null,
      categories: ["correctness"],
      inertWhenUnknown: ["severity"],
      bands: [
        {
          id: "strict",
          fromRound: 7,
          throughRound: null,
          minimalDiff: true,
          accept: { minSeverity: "high", selfInflicted: true },
        },
      ],
      marker: "test ladder",
      wontFixTemplate: "**wont-fix** {marker} {band} {round}",
      deferredTemplate: "**deferred** {marker} {band} {round}",
    };
    const loaded: LoadResult = {
      config,
      anomaly: "",
      configLabel: "bound policy",
    };
    expect(
      ladderGrounds(input, loaded, false, "", "absent").loweredStance,
    ).toBe("declined");
    expect(
      ladderGrounds(
        { ...input, selfInflicted: true },
        loaded,
        false,
        "",
        "absent",
      ).loweredStance,
    ).toBe("accepted");
  });
});
