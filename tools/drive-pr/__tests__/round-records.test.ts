/**
 * The drive's round records (`lib/state/round-records.ts`): what a gate's
 * reading becomes in the state, how it travels in the ledger across clones,
 * and that a fact nobody observed is a gap rather than a zero.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  CODERABBIT_CONFIRMATION_MARKER,
  CODERABBIT_LOGIN,
} from "../../../packages/harness/src/shared/drive/bot-confirmation.ts";
import { NO_OUTCOME_MARKER } from "../../../packages/harness/src/shared/drive/outcome.ts";
import {
  parseRoundInput,
  type RecordedRoundEvidence,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/churn-facts.ts";
import { ROUND_EVIDENCE_WINDOW } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-round-evidence.ts";
import { foldRoundEvidence } from "../../../packages/harness/src/skills/drive-pr/lib/state/record-paths.ts";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { roundRecordsLostThrough } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-rounds.ts";
import {
  ROUND_RECORDS_WINDOW,
  type RoundObservation,
  type RoundRecord,
  withRoundRecord,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/round-records.ts";
import {
  type DriveState,
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  openThreadFacts,
  roundObservation,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/round-observation.ts";
import {
  emptyReport,
  roundObservationOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/status-report.ts";

const LIB = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/lib",
);
const SHA = "a91d4f7c05444444444444444444444444444444";
const AT = "2026-10-01T11:00:00.000Z";

function seen(over: Partial<RoundObservation> = {}): RoundObservation {
  return {
    head: SHA,
    comments: [],
    replies: [],
    unresolved: 0,
    buildFailed: false,
    conflict: false,
    gaps: {},
    ...over,
  };
}

/** The records of rounds 1.. whose gates read these observations, in order. */
const recorded = (...observations: RoundObservation[]): RoundRecord[] =>
  observations.reduce<RoundRecord[]>(
    (records, observed, i) => withRoundRecord(records, i + 1, observed, AT),
    [],
  );

const thread = (
  threadId: string,
  ids: (number | null)[],
  commentsTruncated = false,
) => ({
  threadId,
  commentsTruncated,
  comments: ids.map((id) => ({
    author: "reviewer",
    body: "A finding.",
    url: `https://forge.example/acme/app/pull/7${id === null ? "" : `#discussion_r${id}`}`,
  })),
});

describe("a gate's reading of a round", () => {
  it("gives every fact the gate did not settle a gap, never zero", () => {
    expect(roundObservation({ ...emptyReport(), apiHead: SHA })).toEqual({
      head: SHA,
      comments: null,
      replies: [],
      unresolved: null,
      buildFailed: null,
      conflict: null,
      gaps: {
        newComments: "not-read",
        unresolved: "not-read",
        buildFailed: "not-read",
        conflict: "not-read",
      },
    });
    const pending = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      ci: "pending: tests",
      mergeable: "UNKNOWN",
    });
    expect([pending.buildFailed, pending.conflict]).toEqual([null, null]);
    expect(pending.gaps).toMatchObject({
      buildFailed: "unsettled",
      conflict: "unsettled",
    });
    // A hold's sentinel is not the repository's own checks failing.
    expect(
      roundObservation({ ...emptyReport(), ci: "held: gate" }).buildFailed,
    ).toBeNull();
  });

  it("keeps a failing check and a conflict apart when both hold", () => {
    const both = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      threadsOpen: 2,
      ci: "failing: tests",
      mergeable: "CONFLICTING",
      ...openThreadFacts([thread("T1", [11, 12]), thread("T2", [13])]),
    });
    expect(both).toEqual({
      head: SHA,
      comments: [11, 12, 13],
      replies: [],
      unresolved: 2,
      buildFailed: true,
      conflict: true,
      gaps: {},
    });
  });

  it("tells the drive's own replies and empty follow-ups from review comments", () => {
    const said = (
      id: number,
      body: string,
      over: Record<string, unknown> = {},
    ) => ({
      author: "reviewer",
      authorRepositoryWriter: false,
      body,
      url: `https://forge.example/acme/app/pull/7#discussion_r${id}`,
      ...over,
    });
    const writer = { author: "maintainer", authorRepositoryWriter: true };
    const { comments, replies } = roundObservation({
      ...emptyReport(),
      ...openThreadFacts([
        {
          threadId: "T1",
          comments: [
            // An opening comment is a finding, whoever wrote it and however.
            said(11, "**rejected** — this branch is wrong", writer),
            said(12, "**accepted** — fixed", writer),
            said(13, `Which case?\n\n${NO_OUTCOME_MARKER}`, writer),
            said(14, `Confirmed.\n\n${CODERABBIT_CONFIRMATION_MARKER}`, {
              author: CODERABBIT_LOGIN,
            }),
            said(15, "That still fails on an empty list."),
            said(16, "I agree with the reviewer.", writer),
            said(17, "**accepted** — not the drive's word"),
          ],
        },
      ]),
    });
    expect(comments).toEqual([11, 12, 13, 14, 15, 16, 17]);
    expect(replies).toEqual([12, 13, 14]);
  });

  it("does not count comments it cannot all see, or cannot identify", () => {
    const facts = (threads: ReturnType<typeof thread>[]) =>
      roundObservation({ ...emptyReport(), ...openThreadFacts(threads) });
    const long = facts([thread("T1", [11]), thread("T2", [12], true)]);
    expect([long.comments, long.gaps.newComments]).toEqual([null, "truncated"]);
    const unnumbered = facts([thread("T1", [11, null])]);
    expect([unnumbered.comments, unnumbered.gaps.newComments]).toEqual([
      null,
      "not-read",
    ]);
  });
});

describe("a round's record", () => {
  it("counts the comments above every id an earlier gate saw", () => {
    const records = recorded(
      seen({ comments: [11, 12], unresolved: 2 }),
      // 12 is still open, 14 and 15 came since.
      seen({ comments: [12, 14, 15], unresolved: 3 }),
      seen({ comments: [], unresolved: 0 }),
      seen({ comments: [15, 16], unresolved: 2 }),
    );
    expect(records.map((r) => r.newComments)).toEqual([2, 2, 0, 1]);
    expect(records.map((r) => r.unresolved)).toEqual([2, 3, 0, 2]);
  });

  it("moves the mark past the drive's replies without counting them", () => {
    const records = recorded(
      seen({ comments: [11] }),
      seen({ comments: [11, 12], replies: [12] }),
      seen({ comments: [11, 12, 13], replies: [12] }),
    );
    expect(records.map((r) => r.newComments)).toEqual([1, 0, 1]);
    expect(records.map((r) => r.seenComment)).toEqual([11, 12, 13]);
  });

  it("keeps the mark unknown until a gate reads a comment again", () => {
    const records = recorded(
      seen({ comments: [100, 200] }),
      seen({ comments: null, gaps: { newComments: "truncated" } }),
      seen({ comments: [] }),
      // A thread of round 1 was opened again: 100 and 200 are not new.
      seen({ comments: [100, 200, 201] }),
      seen({ comments: [201, 202] }),
    );
    expect(records.map((r) => r.seenComment)).toEqual([
      200,
      null,
      null,
      201,
      202,
    ]);
    expect(records.map((r) => r.newComments)).toEqual([2, null, null, null, 1]);
    expect(records[3]?.gaps.newComments).toBe("no-earlier-round");
  });

  it("keeps the first observation of a round", () => {
    const first = recorded(seen({ comments: [11], unresolved: 1 }));
    expect(withRoundRecord(first, 1, seen({ unresolved: 0 }), AT)).toEqual(
      first,
    );
  });

  it("cannot tell new comments from old after a round that left no mark", () => {
    const skipped = withRoundRecord(
      recorded(seen({ comments: [11] })),
      3,
      seen({ comments: [12] }),
      AT,
    );
    expect(skipped.map((r) => r.round)).toEqual([1, 3]);
    expect(skipped[1]).toMatchObject({
      newComments: null,
      gaps: { newComments: "no-earlier-round" },
    });
    const unread = recorded(
      seen({ comments: null, gaps: { newComments: "truncated" } }),
      seen({ comments: [12] }),
      seen({ comments: [12, 13] }),
    );
    expect(unread.map((r) => r.newComments)).toEqual([null, null, 1]);
    expect(unread.map((r) => r.gaps.newComments)).toEqual([
      "truncated",
      "no-earlier-round",
      undefined,
    ]);
  });

  it("keeps a bounded number of rounds", () => {
    const many = recorded(
      ...Array.from({ length: ROUND_RECORDS_WINDOW + 4 }, () => seen()),
    );
    expect(many).toHaveLength(ROUND_RECORDS_WINDOW);
    expect(many[0]?.round).toBe(5);
  });

  it("is refused from the command line unless each fact is given or explained", () => {
    const parse = (evidence: unknown) =>
      parseRoundInput(JSON.stringify({ paths: [], evidence }));
    expect(parse(seen())).toMatchObject({ evidence: seen() });
    expect(parse(undefined)).not.toHaveProperty("problem");
    for (const bad of [
      { ...seen(), unresolved: null },
      { ...seen(), gaps: { conflict: "not-read" } },
      { ...seen(), comments: ["11"] },
      { ...seen(), replies: undefined },
      { ...seen(), head: "" },
      [],
    ])
      expect(parse(bad)).toHaveProperty("problem");
  });

  it("populates roundObservationOf.newComments from open thread comments without replies, and keeps unread null", () => {
    const empty = roundObservationOf({ ...emptyReport(), apiHead: SHA });
    expect(empty.newComments).toBeNull();

    const truncated = roundObservationOf({
      ...emptyReport(),
      apiHead: SHA,
      ...openThreadFacts([thread("T1", [11], true)]),
    });
    expect(truncated.newComments).toBeNull();

    const noneOpen = roundObservationOf({
      ...emptyReport(),
      apiHead: SHA,
      threadsOpen: 0,
      ...openThreadFacts([]),
    });
    expect(noneOpen.newComments).toBe(0);

    const counted = roundObservationOf({
      ...emptyReport(),
      apiHead: SHA,
      threadsOpen: 2,
      ...openThreadFacts([
        thread("T1", [11]),
        {
          threadId: "T2",
          comments: [
            {
              author: "reviewer",
              authorRepositoryWriter: false,
              body: "A finding.",
              url: "https://forge.example/acme/app/pull/7#discussion_r12",
            },
            {
              author: "maintainer",
              authorRepositoryWriter: true,
              body: "**accepted** — fixed",
              url: "https://forge.example/acme/app/pull/7#discussion_r13",
            },
          ],
        },
      ]),
    });
    expect(counted.newComments).toBe(2);
    expect(counted.unresolvedThreads).toBe(2);
  });

  it("refuses extra roundEvidence fields such as round in parseRoundInput", () => {
    const valid = {
      head: SHA,
      newComments: 2,
      unresolvedThreads: 1,
      observedAt: AT,
      buildFailed: false,
      hasConflict: false,
    };
    const parsed = parseRoundInput(
      JSON.stringify({ paths: [], roundEvidence: valid }),
    );
    expect(parsed).toMatchObject({ roundEvidence: valid });
    if ("roundEvidence" in parsed && parsed.roundEvidence) {
      expect(Object.keys(parsed.roundEvidence).sort()).toEqual([
        "buildFailed",
        "hasConflict",
        "head",
        "newComments",
        "observedAt",
        "unresolvedThreads",
      ]);
    }
    for (const bad of [
      { ...valid, round: 99 },
      { ...valid, round: "bad" },
      { ...valid, extra: true },
      { ...valid, newComments: -1 },
      "not-an-object",
    ]) {
      expect(
        parseRoundInput(JSON.stringify({ paths: [], roundEvidence: bad })),
      ).toHaveProperty("problem");
    }
  });

  it("foldRoundEvidence keeps the first observation of a round and stamps round last", () => {
    const first: RecordedRoundEvidence = {
      head: SHA,
      newComments: 2,
      unresolvedThreads: 3,
      observedAt: AT,
      buildFailed: true,
      hasConflict: false,
    };
    const afterRound1 = foldRoundEvidence(undefined, first, 1);
    expect(afterRound1).toEqual([{ ...first, round: 1 }]);

    // A second observation of round 1 does not replace the first.
    const later: RecordedRoundEvidence = {
      ...first,
      newComments: 0,
      unresolvedThreads: 0,
      buildFailed: false,
    };
    expect(foldRoundEvidence(afterRound1, later, 1)).toEqual(afterRound1);

    // Even if a caller smuggles `round` or extra keys at runtime, the
    // stamped round wins and extra keys are dropped.
    const smuggled = {
      ...later,
      round: 99,
      extra: "ignored",
    } as unknown as RecordedRoundEvidence;
    const afterRound2 = foldRoundEvidence(afterRound1, smuggled, 2);
    expect(afterRound2).toEqual([
      { ...first, round: 1 },
      { ...later, round: 2 },
    ]);
    expect(Object.keys(afterRound2[1] ?? {}).sort()).toEqual([
      "buildFailed",
      "hasConflict",
      "head",
      "newComments",
      "observedAt",
      "round",
      "unresolvedThreads",
    ]);

    // Window stays bounded to ROUND_EVIDENCE_WINDOW.
    let windowEntries = afterRound2;
    for (let r = 3; r <= ROUND_EVIDENCE_WINDOW + 3; r++) {
      windowEntries = foldRoundEvidence(windowEntries, first, r);
    }
    expect(windowEntries).toHaveLength(ROUND_EVIDENCE_WINDOW);
    expect(windowEntries[0]?.round).toBe(4);
    expect(windowEntries.at(-1)?.round).toBe(ROUND_EVIDENCE_WINDOW + 3);
  });
});

describe("the round records on the drive ledger", () => {
  const records = recorded(
    seen({ comments: [11], unresolved: 1, buildFailed: true, conflict: true }),
    seen({
      comments: null,
      unresolved: 1,
      conflict: null,
      gaps: { newComments: "truncated", conflict: "unsettled" },
    }),
  );
  const state = (over: Partial<DriveState> = {}): DriveState => ({
    ...freshState(999),
    rounds: 2,
    phase: "pass",
    lastCountedHead: SHA,
    roundRecords: records,
    ...over,
  });
  const ledger = (from: DriveState): Ledger =>
    ledgerFromState(from, {
      generation: 4,
      driver: {
        actor: "wt-aaaaaaaaaaaaaaaa",
        clone: "clone-a",
        heartbeat: AT,
        state: "running",
      },
      narrative: [],
      claims: [],
    });
  const published = (from: Ledger, limit?: number): Ledger => {
    const rendered = renderLedger(from, limit);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    if (parsed?.kind !== "ledger") throw new Error(JSON.stringify(parsed));
    return parsed.ledger;
  };
  const resumed = (local: DriveState, from: Ledger): DriveState => {
    const seeded = seedFromLedger(local, from);
    if ("error" in seeded) throw new Error(seeded.error);
    return seeded.state;
  };

  it("resumes in another clone with every gap intact", () => {
    const read = published(ledger(state()));
    expect(read.roundRecords).toEqual(records);
    expect(resumed(freshState(999), read).roundRecords).toEqual(records);
  });

  it("reads a ledger written without them as it always did", () => {
    const { roundRecords: _none, ...before } = state();
    const read = published(ledger(before as DriveState));
    expect(read).not.toHaveProperty("roundRecords");
    // This clone's own history stays, unless the ledger went back behind it.
    expect(resumed(state(), read).roundRecords).toEqual(records);
    expect(resumed(state(), { ...read, round: 1 }).roundRecords).toEqual([]);
  });

  it("leaves a malformed history out, reads the rest and says it was lost", () => {
    for (const bad of [
      "two",
      [{ ...records[0], newComments: -1 }],
      [{ ...records[0], newComments: null }],
      [records[1], records[0]],
      [{ ...records[0], round: 9 }],
    ]) {
      const read = published({
        ...ledger(state()),
        roundRecords: bad as RoundRecord[],
      });
      expect(read).not.toHaveProperty("roundRecords");
      expect(read.round).toBe(2);
      expect(roundRecordsLostThrough(read)).toBe(2);
      // The clone that resumes goes on counting, and publishes the loss.
      const next = resumed(freshState(999), read);
      expect(next.roundRecords).toBeUndefined();
      expect(roundRecordsLostThrough(published(ledger(next)))).toBe(2);
    }
    expect(roundRecordsLostThrough(published(ledger(state())))).toBe(0);
    const { roundRecords: _none, ...never } = state();
    expect(
      roundRecordsLostThrough(published(ledger(never as DriveState))),
    ).toBe(0);
  });

  it("reads a stored state whose history does not read, without it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "round-records-"));
    try {
      const store = join(LIB, "state/store.ts");
      const init = Bun.spawnSync(["git", "init", "--quiet", dir]);
      expectSpawnExit(
        {
          stdout: "",
          stderr: init.stderr.toString(),
          exitCode: init.exitCode,
        },
        0,
      );
      const run = async (body: string) => {
        const child = Bun.spawn([process.execPath, "-e", body], {
          cwd: dir,
          env: {
            ...Object.fromEntries(
              Object.entries(process.env).filter(
                ([k]) => !k.startsWith("DRIVE_PR_"),
              ),
            ),
            DRIVE_PR_STATE_DIR: dir,
          },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expectSpawnExit({ stdout, stderr, exitCode }, 0);
        return JSON.parse(stdout) as Partial<DriveState>;
      };
      for (const bad of [
        // An earlier release resumed at a lower round and kept the field.
        recorded(seen(), seen(), seen()),
        // A later release gave a reason this one does not know.
        [{ ...records[1], gaps: { newComments: "a-later-reason" } }],
      ]) {
        const read = await run(`
          const { openStore, readStateRow, resolveStateDir, writeStateRow } = await import(${JSON.stringify(store)});
          writeStateRow(await resolveStateDir(), "999", ${JSON.stringify(JSON.stringify({ ...state(), roundRecords: bad }))});
          const store = await openStore("999");
          await store.update((s) => ({ ...s, phase: "read" }));
          const row = readStateRow(await resolveStateDir(), "999");
          console.log(JSON.stringify({ ...store.read().state, kept: JSON.parse(row.text) }));
        `);
        // The next write keeps the loss, so a later read still knows of it.
        expect(read).toMatchObject({
          rounds: 2,
          phase: "read",
          roundRecordsLost: 2,
          kept: { roundRecordsLost: 2 },
        });
        expect(read).not.toHaveProperty("roundRecords");
      }
      expect(isUsableState(state({ roundRecords: [] }), 999)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives way first when the comment is too long, and says so", () => {
    const many = ledger(
      state({
        rounds: ROUND_RECORDS_WINDOW,
        roundRecords: recorded(
          ...Array.from({ length: ROUND_RECORDS_WINDOW }, () => seen()),
        ),
      }),
    );
    const whole = renderLedger(many);
    if ("error" in whole) throw new Error(whole.error);
    const read = published(many, Buffer.byteLength(whole.body) - 1);
    expect(read.roundRecords?.map((r) => r.round)).toEqual([18, 19, 20]);
    expect(read.cut).toEqual(["the older round records"]);
    // The rounds it dropped are lost; one after them would be one never kept.
    expect(roundRecordsLostThrough(read)).toBe(17);
    expect(resumed(freshState(999), read).roundRecordsLost).toBe(17);
  });

  it("never costs the ledger another field, or its place, at any size", () => {
    const full = (over: Partial<DriveState>): Ledger => ({
      ...ledger(
        state({
          rounds: ROUND_RECORDS_WINDOW,
          roundPaths: [19, 20].map((round) => ({
            round,
            paths: ["src/a.ts"],
            severe: true,
            blobs: { "src/a.ts": "b".repeat(40) },
          })),
          ciActions: [1, 2, 3].map((round) => ({
            at: AT,
            round,
            action: "rerun" as const,
            detail: "the runner went away",
          })),
          resolvedParks: [
            {
              key: "PRRT_1",
              kind: "thread",
              reason: "Keep the old flag?",
              outcome: "answered",
              answers: [],
              parkedAt: AT,
              resolvedAt: AT,
            },
          ],
          roundRecords: [],
          ...over,
        }),
      ),
      narrative: ["Round 19 fixed the parser.", "Round 20 waits."],
    });
    const plain = full({});
    for (const count of [1, 3, ROUND_RECORDS_WINDOW]) {
      const carrying = full({
        roundRecords: recorded(
          ...Array.from({ length: count }, () => seen({ comments: [3e9] })),
        ),
      });
      const whole = renderLedger(carrying);
      if ("error" in whole) throw new Error(whole.error);
      const seenSteps = new Set<string>();
      for (let limit = 600; limit <= Buffer.byteLength(whole.body); limit++) {
        const without = renderLedger(plain, limit);
        const withRounds = renderLedger(carrying, limit);
        if ("error" in without) {
          expect(withRounds).toHaveProperty("error");
          continue;
        }
        if ("error" in withRounds)
          throw new Error(`${limit}: ${withRounds.error}`);
        expect(Buffer.byteLength(withRounds.body)).toBeLessThanOrEqual(limit);
        const { roundRecords, cut, ...rest } = withRounds.ledger;
        const { cut: cutWithout, ...restWithout } = without.ledger;
        expect(rest).toEqual(restWithout);
        const named = cut.filter((c) => c.endsWith("round records"));
        expect(cut.filter((c) => !named.includes(c))).toEqual(cutWithout);
        seenSteps.add(named[0] ?? (roundRecords ? "whole" : "unnamed"));
        // Only the bytes of its own name keep a cut from being named.
        if (roundRecords === undefined && named.length === 0)
          expect(limit - Buffer.byteLength(withRounds.body)).toBeLessThan(120);
      }
      expect([...seenSteps]).toContain("the round records");
    }
  }, 60_000);
});
