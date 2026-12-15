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
import { leaveOf } from "../lib/need-leaves.ts";
import { questionRecords } from "../lib/question-record.ts";
import { closeStateDb } from "../lib/state.ts";
import { input, NOW, REPO } from "./line-fixtures.ts";

const PARKED_AT = "2026-11-03T09:00:00.000Z";
const URL = "https://forge.example/acme/app/pull/7#issuecomment-1";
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
    actions: [],
    open: new Map([[REPO, [7]]]),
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
            digest: digest("a"),
            parkedAt: PARKED_AT,
            outcome: "answered",
            at: "2026-11-03T17:00:00.000Z",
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
          at: "2026-11-03T17:00:00.000Z",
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
