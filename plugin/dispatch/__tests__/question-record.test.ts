/**
 * A question's durable record (`question-record.ts`): one identity across
 * ticks and framings of one occurrence, and an answer whose sending and whose
 * outcome are told apart, on the line, in the settled list and through the
 * state the dashboard reads.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMs } from "../../shared/time.ts";
import type { LineDecision, LineNeed } from "../lib/dashboard-contract.ts";
import type { QuestionRecord } from "../lib/line-evidence-contract.ts";
import { stateAnswer, writeLine } from "../lib/line-store.ts";
import { buildLine } from "../lib/line.ts";
import {
  insertLeaves,
  leaveOf,
  leftQuestions,
  readSettled,
  settleReceipts,
} from "../lib/need-leaves.ts";
import type { ParkLeft } from "../lib/park-events.ts";
import { questionRecords } from "../lib/question-record.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { input, NOW, REPO } from "./line-fixtures.ts";

const PARKED_AT = "2026-11-03T09:00:00.000Z";
const URL = "https://forge.example/acme/app/pull/7#issuecomment-1";
const SETTLED_AT = "2026-11-03T17:00:00.000Z";
const digest = (letter: string) => letter.repeat(12);

const decision = (fields: Partial<LineDecision> = {}): LineDecision => ({
  key: "PRRT_1",
  kind: "thread",
  digest: digest("a"),
  parkedAt: PARKED_AT,
  lines: [],
  question: "Keep the old name?",
  recommendation: null,
  decisionClass: "scope",
  ...fields,
});

const need = (d: LineDecision, fields: Partial<LineNeed> = {}): LineNeed => ({
  cause: "parked",
  stage: "rearm",
  repo: REPO,
  target: "PR #7",
  pr: 7,
  item: null,
  url: "https://forge.example/acme/app/pull/7",
  title: null,
  since: PARKED_AT,
  reason: "parked",
  decisions: [d],
  notified: null,
  workspaces: [],
  ...fields,
});

const recorded = (n: LineNeed, before: readonly LineNeed[] = []): LineNeed => {
  const [out] = questionRecords([n], before);
  if (out === undefined) throw new Error("no need");
  return out;
};
const recordOf = (
  n: LineNeed,
  before?: readonly LineNeed[],
): QuestionRecord => {
  const record = recorded(n, before).decisions[0]?.questionRecord;
  if (record === undefined) throw new Error("no record");
  return record;
};

const answer = (at: string, stale = false) => ({
  author: "maintainer",
  at,
  url: URL,
  ...(stale
    ? { stale: { digest: digest("a") } }
    : {
        choice: {
          option: "keep",
          recommended: true,
          form: "choose" as const,
        },
      }),
});

describe("a question's identity", () => {
  it("stays the same across ticks, hosts and framings of one occurrence", () => {
    const first = recordOf(need(decision()));
    expect(first).toMatchObject({
      version: digest("a"),
      receiver: `drive@${REPO}#7`,
      sent: null,
      receipt: null,
    });
    const reframed = recordOf(
      need(decision({ digest: digest("b") }), { since: NOW }),
    );
    expect([reframed.id, reframed.version]).toEqual([first.id, digest("b")]);
  });

  it("is another for the same item parked again, and for another question", () => {
    const ids = [
      need(decision()),
      need(decision({ parkedAt: NOW })),
      need(decision({ key: "PRRT_2" })),
      need(decision(), { target: "PR #8", pr: 8 }),
      need(decision(), { repo: "acme/other" }),
    ].map((n) => recordOf(n).id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("keeps the identity the line before gave a question with no time of its own", () => {
    const { parkedAt: _none, ...timeless } = decision();
    const untimed = (since: string) =>
      need(timeless, { cause: "stalled", since });
    const before = recorded(untimed(PARKED_AT));
    expect(recordOf(untimed(NOW), [before]).id).toBe(recordOf(before).id);
    expect(recordOf(untimed(NOW)).id).not.toBe(recordOf(before).id);
  });

  const release = (target: string, covers: string[]) => {
    const { parkedAt: _none, ...timeless } = decision({ key: "release" });
    return need(timeless, {
      cause: "release-owed",
      target,
      covers,
      pr: null,
    });
  };

  it("goes on with a group of releases whose target moved", () => {
    const before = recorded(release("v1", ["v1", "v2"]));
    expect(recordOf(release("v2", ["v2"]), [before]).id).toBe(
      recordOf(before).id,
    );
    expect(recordOf(release("v3", ["v3"]), [before]).id).not.toBe(
      recordOf(before).id,
    );
  });

  it("stays with the part that keeps the target when a group splits", () => {
    const before = recorded(release("v1", ["v1", "v2"]));
    const ids = questionRecords(
      [release("v2", ["v2"]), release("v1", ["v1"])],
      [before],
    ).map((n) => n.decisions[0]?.questionRecord?.id);
    expect(ids[1]).toBe(recordOf(before).id);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("the stages of an answer", () => {
  it("shows a sent answer as sent, with no receipt", () => {
    const { sent, receipt } = recordOf(
      need(decision({ answers: [answer(NOW)] })),
    );
    expect(sent).toEqual({
      actor: "maintainer",
      authenticatedBy: "forge",
      at: NOW,
      option: "keep",
      url: URL,
    });
    expect(receipt).toBeNull();
  });

  it("gives an answer to an earlier framing an expired receipt", () => {
    expect(
      recordOf(need(decision({ answers: [answer(NOW, true)] }))).receipt,
    ).toMatchObject({ outcome: "expired" });
  });

  it("takes the receipt from the station alone", () => {
    const counted = (outcome: "done" | "held" | "refused" | null) =>
      recordOf(
        need(
          decision({
            answers: [answer(NOW)],
            answer: {
              station: "pickup",
              address: `pickup@${REPO}#ENG-4`,
              on: "tracker",
              framedBy: "dispatcher",
            },
            acted: {
              answer: `${URL} ${NOW}`,
              option: "keep",
              author: "maintainer",
              outcome,
              detail: "released",
            },
          }),
        ),
      );
    expect(counted(null)).toMatchObject({
      receiver: `pickup@${REPO}#ENG-4`,
      sent: { actor: "maintainer", authenticatedBy: "tracker", at: NOW },
      receipt: null,
    });
    expect(counted("done").receipt).toEqual({
      outcome: "acted",
      at: null,
      detail: "released",
    });
    expect(counted("held").receipt?.outcome).toBe("held");
    expect(counted("refused").receipt?.outcome).toBe("refused");
  });
});

describe("the record after its need left the line", () => {
  const evidence = {
    answers: () => [],
    parks: [],
    answered: [],
    actions: [],
    open: new Map([[REPO, [7]]]),
  };
  const shown = (author: string, option: string, at = NOW) => ({
    author,
    at,
    url: `${URL}-${author}`,
    choice: { option, recommended: false, form: "choose" as const },
  });
  const park = (
    key: string,
    answers: ParkLeft["answers"],
    fields: Partial<ParkLeft> = {},
  ): ParkLeft => ({
    repo: REPO,
    target: "PR #7",
    key,
    kind: "thread",
    digest: digest("a"),
    parkedAt: PARKED_AT,
    outcome: "answered",
    at: SETTLED_AT,
    answers,
    people: answers.map((a) => a.author),
    option: answers[0]?.choice?.option ?? null,
    recommended: null,
    words: answers.map((a) => `chose ${a.choice?.option}`),
    url: answers[0]?.url ?? null,
    ...fields,
  });
  const read = (key: string, answers: ParkLeft["answers"]) => ({
    repo: REPO,
    target: "PR #7",
    key,
    digest: digest("a"),
    parkedAt: PARKED_AT,
    answers,
  });
  /** A need that asks two questions, `k1` and `k2`. */
  const two = (...over: Array<Partial<LineDecision>>): LineNeed =>
    recorded(
      need(decision(), {
        decisions: ["k1", "k2"].map((key, i) => decision({ key, ...over[i] })),
      }),
    );
  const stages = (entry: { questions?: QuestionRecord[] } | undefined) =>
    entry?.questions?.map(({ sent, receipt }) => [
      sent && [sent.actor, sent.option, sent.at],
      receipt?.outcome ?? null,
    ]);
  const rearm = {
    repo: REPO,
    target: "PR #7",
    stage: "rearm",
    reason: "every parked item answered (2): re-arm on any account",
  };

  it("says the answer was acted on, by whom and how", () => {
    const left = recorded(need(decision({ answers: [answer(NOW)] })));
    const settled = leaveOf(
      left,
      [],
      {
        ...evidence,
        parks: [
          {
            repo: REPO,
            target: "PR #7",
            key: "PRRT_1",
            kind: "thread",
            digest: digest("a"),
            parkedAt: PARKED_AT,
            outcome: "answered",
            at: SETTLED_AT,
            answers: [answer(NOW)],
            people: ["maintainer"],
            option: "keep",
            recommended: true,
            words: ["keep"],
            url: URL,
          },
        ],
      },
      NOW,
    );
    expect(settled.questions).toEqual([
      {
        ...recordOf(left),
        sent: {
          actor: "maintainer",
          authenticatedBy: "forge",
          at: NOW,
          option: "keep",
          url: URL,
        },
        receipt: {
          outcome: "acted",
          at: SETTLED_AT,
          detail: "keep",
        },
      },
    ]);
  });

  it("never calls an answer acted on because its question went away", () => {
    const left = recorded(need(decision({ answers: [answer(NOW)] })));
    const gone = leaveOf(
      left,
      [],
      { ...evidence, open: new Map([[REPO, []]]) },
      NOW,
    );
    expect(gone.by).toBe("facts");
    expect(gone.questions?.[0]?.receipt).toMatchObject({ outcome: "expired" });
    const unanswered = leaveOf(recorded(need(decision())), [], evidence, NOW);
    expect(unanswered.questions?.[0]).toMatchObject({
      sent: null,
      receipt: null,
    });
  });

  it("settles each question of a need from its own evidence", () => {
    const settled = (...parks: ParkLeft[]) =>
      stages(leaveOf(two(), [], { ...evidence, parks }, NOW));
    expect(
      settled(
        park("k1", [shown("alice", "keep")]),
        park("k2", [shown("bob", "drop", PARKED_AT)]),
      ),
    ).toEqual([
      [["alice", "keep", NOW], "acted"],
      [["bob", "drop", PARKED_AT], "acted"],
    ]);
    // Nobody answered `k2`: it claims no answer, no person and no receipt.
    const withdrawn = park("k2", [], { outcome: "removed" });
    for (const parks of [
      [park("k1", [shown("alice", "keep")]), withdrawn],
      [withdrawn, park("k1", [shown("alice", "keep")])],
      [park("k1", [shown("alice", "keep")])],
    ])
      expect(settled(...parks)).toEqual([
        [["alice", "keep", NOW], "acted"],
        [null, null],
      ]);
    // The same key, parked another time or framed in other words.
    for (const other of [{ parkedAt: NOW }, { digest: digest("b") }])
      expect(settled(park("k1", [shown("alice", "keep")], other))).toEqual([
        [null, null],
        [null, null],
      ]);
  });

  it("names one person for an answer several gave", () => {
    const both = [shown("alice", "keep"), shown("bob", "keep")];
    const [first] =
      leaveOf(two(), [], { ...evidence, parks: [park("k1", both)] }, NOW)
        .questions ?? [];
    expect(first?.sent?.actor).toBe("alice");
  });

  it("shows an answer the tick read as sent until its receipt is ingested", () => {
    // Alice and Bob disagreed on `k2`; Alice's newest answer agrees with Bob's.
    const disputed = two(
      {},
      { answers: [shown("alice", "drop"), shown("bob", "keep")] },
    );
    const left = leaveOf(
      disputed,
      [],
      {
        ...evidence,
        actions: [rearm],
        answered: [
          read("k1", [shown("alice", "keep")]),
          read("k2", [shown("bob", "keep"), shown("alice", "keep")]),
        ],
      },
      NOW,
    );
    expect(left.by).toBe("tick");
    expect(stages(left)).toEqual([
      [["alice", "keep", NOW], null],
      [[expect.any(String), "keep", NOW], null],
    ]);
  });

  it("records the question a person answered while its need goes on", () => {
    const before = two();
    const rest = { ...before, decisions: before.decisions.slice(1) };
    const gone = (ev: Partial<Parameters<typeof leftQuestions>[2]>) =>
      leftQuestions([before], [rest], { ...evidence, ...ev }, NOW);
    const [entry, ...others] = gone({
      answered: [read("k1", [shown("alice", "keep")])],
    });
    expect(others).toEqual([]);
    expect(entry).toMatchObject({
      targets: ["PR #7"],
      by: "person",
      who: "alice",
      option: "keep",
      how: expect.stringContaining("its card stays open"),
    });
    expect(stages(entry)).toEqual([[["alice", "keep", NOW], null]]);
    // Nobody answered it: its removed occurrence is still recorded, carrying its unanswered state.
    expect(gone({})).toHaveLength(1);
    expect(gone({})[0]).toMatchObject({ by: "facts", who: null });
    expect(stages(gone({})[0])).toEqual([[null, null]]);
    expect(
      leftQuestions(
        [before],
        [before],
        { ...evidence, answered: [read("k1", [shown("alice", "keep")])] },
        NOW,
      ),
    ).toEqual([]);
  });

  it("writes a later receipt onto the question it is for, and no other", () => {
    const root = mkdtempSync(join(tmpdir(), "jig-question-receipt-"));
    try {
      const db = stateDb(root);
      const sent = [shown("alice", "keep")];
      const answered = [read("k1", sent), read("k2", sent)];
      insertLeaves(db, [
        leaveOf(two(), [], { ...evidence, actions: [rearm], answered }, NOW),
      ]);
      const now = () => stages(readSettled(db, parseMs(SETTLED_AT), [])[0]);
      settleReceipts(db, [
        park("k1", sent),
        park("k2", sent, { parkedAt: NOW }),
      ]);
      expect(now()).toEqual([
        [["alice", "keep", NOW], "acted"],
        [["alice", "keep", NOW], null],
      ]);
      settleReceipts(db, [park("k2", [], { outcome: "removed" })]);
      expect(now()?.[1]?.[1]).toBe("expired");
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the answer a station carried out", () => {
  it("has the time it was given, or none", () => {
    const left = recorded(need(decision(), { cause: "stalled" }));
    const at = (given: string) =>
      leaveOf(
        left,
        [],
        {
          parks: [],
          answered: [],
          actions: [],
          open: new Map(),
          answers: () => [
            {
              key: "PRRT_1",
              digest: digest("a"),
              author: "maintainer",
              option: "keep",
              answer: given,
              claimedAt: SETTLED_AT,
              outcome: "done",
              detail: null,
            },
          ],
        },
        SETTLED_AT,
      ).questions?.[0];
    expect(at(`${URL} ${NOW}`)).toMatchObject({
      sent: { at: NOW, url: URL },
      receipt: { outcome: "acted", at: null },
    });
    expect(at(URL)?.sent?.at).toBeNull();
  });
});

describe("the record through the dashboard's state", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "jig-question-record-"));
  });
  afterEach(() => {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("carries identity, version, receiver and both stages unchanged", () => {
    const asked = recorded(need(decision({ answers: [answer(NOW)] })));
    writeLine({ ...buildLine(input()), needs: [asked] }, "{}", root);
    const answered = stateAnswer(parseMs(NOW), root, null);
    if (!answered.ok) throw new Error(answered.failure.reason);
    const served = JSON.parse(JSON.stringify(answered.value)) as {
      line: { needs: LineNeed[] };
    };
    expect(served.line.needs[0]?.decisions[0]?.questionRecord).toEqual(
      recordOf(asked),
    );
  });
});
