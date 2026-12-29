import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { ParkedDecision } from "@jig/protocol/contract";
import {
  MAX_QUESTION_BYTES,
  readTopicQuestion,
  type TopicQuestion,
} from "@jig/protocol/topics";
import type { NeedAct } from "../../../../../plugin/shared/acts.ts";
import {
  framingDigest,
  questionDigest,
  questionFits,
} from "../../storage/question-record.ts";
import {
  checkAskCall,
  classifyQuestionPolicy,
  compareTopicQuestions,
  isOrdinaryQuestionKind,
  ORDINARY_QUESTION_KINDS,
  orderTopicOptions,
  orderTopicQuestions,
  TopicDigestError,
  topicQuestionDigest,
} from "../questions.ts";

function makeWording(
  overrides: {
    readonly id?: string;
    readonly cls?: string;
    readonly options?: ParkedDecision["call"]["options"];
    readonly recommended?: string;
    readonly question?: string;
    readonly why?: string;
    readonly alreadyDone?: string;
    readonly steps?: string[];
    readonly facts?: ParkedDecision["facts"];
    readonly interplay?: ParkedDecision["interplay"];
    readonly sheet?: string;
  } = {},
): ParkedDecision {
  const options = overrides.options ?? [
    {
      id: "a",
      name: "Option A",
      summary: "Keep a single screen.",
      pay: ["Longer page."],
      reversible: true,
    },
    {
      id: "b",
      name: "Option B",
      summary: "Split into two screens.",
      pay: ["Extra click."],
      reversible: true,
    },
  ];
  const base: ParkedDecision = {
    schema: "parked-decision/v1",
    class: overrides.cls ?? "design",
    call: {
      id: overrides.id ?? "q1",
      question: overrides.question ?? "Should we keep one screen or split it?",
      options,
      recommended: overrides.recommended ?? options[0]?.id ?? "a",
      why:
        overrides.why ?? "One screen keeps related choices visible together.",
    },
    steps: overrides.steps ?? [],
    alreadyDone: overrides.alreadyDone ?? "Compared both layouts.",
  };
  if (overrides.facts !== undefined) base.facts = overrides.facts;
  if (overrides.interplay !== undefined) base.interplay = overrides.interplay;
  if (overrides.sheet !== undefined) base.sheet = overrides.sheet;
  return base;
}

function makeQuestion(
  overrides: Partial<TopicQuestion> & {
    readonly wordingOverrides?: Parameters<typeof makeWording>[0];
  } = {},
): TopicQuestion {
  const wording = overrides.wording ?? makeWording(overrides.wordingOverrides);
  const effects =
    overrides.effects ??
    Object.fromEntries(
      wording.call.options.map((opt) => [opt.id, `Proceed with ${opt.name}.`]),
    );
  const parsed = readTopicQuestion({
    wording,
    assignee: overrides.assignee ?? "github:alice",
    holdsUp: overrides.holdsUp ?? ["checkout-redesign"],
    stopped: overrides.stopped ?? false,
    effects,
    dueAtMs: overrides.dueAtMs ?? null,
    device: overrides.device ?? "unstated",
    evidence: overrides.evidence ?? [],
    links: overrides.links ?? [],
    combinedOptions: overrides.combinedOptions ?? {},
  });
  if (!parsed.ok) {
    throw new TypeError(`fixture failed: ${parsed.at}`);
  }
  return parsed.value;
}

describe("ordinary vs protected classification table", () => {
  const optionCases: readonly {
    readonly label: string;
    readonly reversibles: readonly (boolean | undefined)[];
    readonly allReversible: boolean;
  }[] = [
    {
      label: "all reversible",
      reversibles: [true, true] as const,
      allReversible: true,
    },
    {
      label: "one reversible, one false",
      reversibles: [true, false] as const,
      allReversible: false,
    },
    {
      label: "none reversible",
      reversibles: [false, false] as const,
      allReversible: false,
    },
    {
      label: "one reversible, one missing",
      reversibles: [true, undefined] as const,
      allReversible: false,
    },
    {
      label: "all missing",
      reversibles: [undefined, undefined] as const,
      allReversible: false,
    },
  ];

  const kinds: readonly { readonly kind: string; readonly listed: boolean }[] =
    [
      ...ORDINARY_QUESTION_KINDS.map((kind) => ({ kind, listed: true })),
      { kind: "payment", listed: false },
      { kind: "release", listed: false },
      { kind: "constructor", listed: false },
      { kind: "toString", listed: false },
    ];

  const acts: readonly NeedAct[] = ["Decide", "Authorize"];

  test("only rows with listed kind, act Decide, and every option reversible=true are ordinary", () => {
    expect(ORDINARY_QUESTION_KINDS.length).toBeGreaterThan(0);
    for (const kind of ORDINARY_QUESTION_KINDS) {
      expect(isOrdinaryQuestionKind(kind)).toBe(true);
    }
    expect(isOrdinaryQuestionKind("payment")).toBe(false);
    expect(isOrdinaryQuestionKind("release")).toBe(false);
    expect(isOrdinaryQuestionKind("toString")).toBe(false);

    for (const { kind, listed } of kinds) {
      for (const act of acts) {
        for (const optCase of optionCases) {
          const wording = makeWording({
            cls: kind,
            options: optCase.reversibles.map((rev, idx) => {
              const option: ParkedDecision["call"]["options"][number] = {
                id: `o${idx}`,
                name: `Option ${idx}`,
                summary: `Summary ${idx}.`,
                pay: [`Cost ${idx}.`],
              };
              if (rev !== undefined) option.reversible = rev;
              return option;
            }),
            recommended: "o0",
          });
          const verdict = classifyQuestionPolicy({ wording }, act);
          const expectedOrdinary =
            listed && act === "Decide" && optCase.allReversible;

          expect(verdict.policy).toBe(
            expectedOrdinary ? "ordinary" : "protected",
          );
          expect(verdict.reason.length).toBeGreaterThan(0);
          if (expectedOrdinary) {
            expect(verdict.reasons).toEqual([]);
          } else {
            expect(verdict.reasons.length).toBeGreaterThan(0);
            if (!listed) {
              expect(verdict.reasons.includes("kind-not-ordinary")).toBe(true);
            }
            if (act === "Authorize" || kind === "release") {
              expect(verdict.reasons.includes("act-not-decide")).toBe(true);
            }
            if (optCase.reversibles.includes(false)) {
              expect(verdict.reasons.includes("option-irreversible")).toBe(
                true,
              );
            }
            if (optCase.reversibles.includes(undefined)) {
              expect(
                verdict.reasons.includes("option-reversibility-unstated"),
              ).toBe(true);
            }
          }
        }
      }
    }
  });

  test("an Authorize class in acts table cannot be downgraded by passing act Decide", () => {
    const wording = makeWording({ cls: "release" });
    const verdict = classifyQuestionPolicy({ wording }, "Decide");
    expect(verdict.policy).toBe("protected");
    expect(verdict.reasons.includes("act-not-decide")).toBe(true);
  });

  test("non-Decide acts such as Merge and Reply stay protected", () => {
    const wording = makeWording({ cls: ORDINARY_QUESTION_KINDS[0] });
    for (const act of ["Merge", "Reply", "Do", "Investigate"] as const) {
      const verdict = classifyQuestionPolicy({ wording }, act);
      expect(verdict.policy).toBe("protected");
      expect(verdict.reasons.includes("act-not-decide")).toBe(true);
    }
  });
});

describe("topic question digest", () => {
  const shelfA1 = {
    shelfId: "shelf-a",
    version: 1,
    manifestDigest: `sha256:${"1".repeat(64)}`,
  };
  const shelfA2 = {
    shelfId: "shelf-a",
    version: 2,
    manifestDigest: `sha256:${"2".repeat(64)}`,
  };
  const shelfB1 = {
    shelfId: "shelf-b",
    version: 1,
    manifestDigest: `sha256:${"3".repeat(64)}`,
  };
  const shelfB2 = {
    shelfId: "shelf-b",
    version: 2,
    manifestDigest: `sha256:${"4".repeat(64)}`,
  };

  test("changes when any covered part changes", () => {
    const base = makeQuestion({
      evidence: [{ shelfId: "shelf-a", version: 1, optionId: "a" }],
    });
    const baseDigest = topicQuestionDigest(base, [shelfA1, shelfB1]);
    expect(baseDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Wording question changed
    expect(
      topicQuestionDigest(
        makeQuestion({
          evidence: base.evidence,
          wordingOverrides: { question: "Different question?" },
        }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Option summary changed
    const changedOptionWording = makeWording();
    const firstOpt = changedOptionWording.call.options[0];
    if (firstOpt) firstOpt.summary = "Changed summary.";
    expect(
      topicQuestionDigest(
        makeQuestion({
          wording: changedOptionWording,
          evidence: base.evidence,
        }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Option reversible flag changed
    const changedRevWording = makeWording();
    const firstRev = changedRevWording.call.options[0];
    if (firstRev) firstRev.reversible = false;
    expect(
      topicQuestionDigest(
        makeQuestion({ wording: changedRevWording, evidence: base.evidence }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Effects changed
    expect(
      topicQuestionDigest(
        makeQuestion({
          evidence: base.evidence,
          effects: {
            a: "Different effect for A.",
            b: "Proceed with Option B.",
          },
        }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Cited shelf version changed
    expect(
      topicQuestionDigest(
        makeQuestion({
          evidence: [{ shelfId: "shelf-a", version: 2, optionId: "a" }],
        }),
        [shelfA1, shelfA2, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Cited shelf optionId changed
    expect(
      topicQuestionDigest(
        makeQuestion({
          evidence: [{ shelfId: "shelf-a", version: 1, optionId: "b" }],
        }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Combined options changed
    expect(
      topicQuestionDigest(
        makeQuestion({
          evidence: base.evidence,
          combinedOptions: { b: ["a"] },
        }),
        [shelfA1, shelfB1],
      ),
    ).not.toBe(baseDigest);

    // Cited shelf manifestDigest changed
    expect(
      topicQuestionDigest(base, [
        { ...shelfA1, manifestDigest: `sha256:${"9".repeat(64)}` },
        shelfB1,
      ]),
    ).not.toBe(baseDigest);
  });

  test("stays identical when uncovered parts or uncited shelf pages change", () => {
    const base = makeQuestion({
      evidence: [{ shelfId: "shelf-a", version: 1, optionId: "a" }],
    });
    const baseDigest = topicQuestionDigest(base, [shelfA1, shelfB1]);

    // Uncovered metadata fields changed
    const metadataChanged = makeQuestion({
      evidence: base.evidence,
      assignee: "github:bob",
      holdsUp: ["other-work", "another-work"],
      stopped: true,
      dueAtMs: 1_800_000_000_000,
      device: "phone",
      links: [{ relation: "blocks", peerId: "q9" }],
    });
    expect(topicQuestionDigest(metadataChanged, [shelfA1, shelfB1])).toBe(
      baseDigest,
    );

    // Uncited shelf page gets a newer version or new uncited page is added
    expect(topicQuestionDigest(base, [shelfA1, shelfB2])).toBe(baseDigest);
    expect(
      topicQuestionDigest(base, [
        shelfA1,
        shelfB1,
        shelfB2,
        {
          shelfId: "shelf-c",
          version: 7,
          manifestDigest: `sha256:${"c".repeat(64)}`,
        },
      ]),
    ).toBe(baseDigest);

    // Newer version of the cited page exists on the shelf, but question still cites v1
    expect(topicQuestionDigest(base, [shelfA1, shelfA2, shelfB1])).toBe(
      baseDigest,
    );
  });

  test("field order in input changes nothing", () => {
    const q1 = makeQuestion({
      evidence: [
        { shelfId: "shelf-a", version: 1, optionId: "a" },
        { shelfId: "shelf-b", version: 1 },
      ],
      effects: { a: "Do A.", b: "Do B." },
    });

    const reorderedWording: ParkedDecision = {
      alreadyDone: q1.wording.alreadyDone,
      steps: [...q1.wording.steps],
      call: {
        why: q1.wording.call.why,
        recommended: q1.wording.call.recommended,
        options: q1.wording.call.options.map((opt) => ({
          ...(opt.reversible !== undefined
            ? { reversible: opt.reversible }
            : {}),
          pay: [...opt.pay],
          summary: opt.summary,
          name: opt.name,
          id: opt.id,
        })),
        question: q1.wording.call.question,
        id: q1.wording.call.id,
      },
      class: q1.wording.class,
      schema: q1.wording.schema,
    };

    const q2: TopicQuestion = {
      ...q1,
      wording: reorderedWording,
      effects: { b: "Do B.", a: "Do A." },
      evidence: [
        { version: 1, shelfId: "shelf-b" },
        { optionId: "a", version: 1, shelfId: "shelf-a" },
      ],
    };

    expect(topicQuestionDigest(q1, [shelfA1, shelfB1])).toBe(
      topicQuestionDigest(q2, [shelfB1, shelfA1]),
    );
  });

  test("requires one valid manifest digest per cited shelf version and rejects conflicting duplicates", () => {
    const cited = makeQuestion({
      evidence: [{ shelfId: "shelf-a", version: 1, optionId: "a" }],
    });
    // Missing shelf list or omitted cited version
    expect(() => topicQuestionDigest(cited)).toThrow(TopicDigestError);
    expect(() => topicQuestionDigest(cited, [shelfB1])).toThrow(
      TopicDigestError,
    );
    expect(() => topicQuestionDigest(cited, [shelfA2])).toThrow(
      TopicDigestError,
    );
    // Invalid manifestDigest on cited version
    expect(() =>
      topicQuestionDigest(cited, [
        { shelfId: "shelf-a", version: 1, manifestDigest: "not-a-digest" },
      ]),
    ).toThrow(TopicDigestError);
    // Conflicting duplicate shelf entries rejected regardless of input order
    const conflictA = {
      ...shelfA1,
      manifestDigest: `sha256:${"e".repeat(64)}`,
    };
    expect(() => topicQuestionDigest(cited, [shelfA1, conflictA])).toThrow(
      TopicDigestError,
    );
    expect(() => topicQuestionDigest(cited, [conflictA, shelfA1])).toThrow(
      TopicDigestError,
    );
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(TopicDigestError);
        return (e as TopicDigestError).code;
      }
      return "none";
    };
    expect(codeOf(() => topicQuestionDigest(cited, [shelfB1]))).toBe(
      "missing-shelf-manifest",
    );
    expect(codeOf(() => topicQuestionDigest(cited, [shelfA1, conflictA]))).toBe(
      "conflicting-shelf-manifest",
    );
    // Identical duplicate shelf entries are idempotent and order-independent
    expect(topicQuestionDigest(cited, [shelfA1, shelfA1])).toBe(
      topicQuestionDigest(cited, [shelfA1]),
    );
    // Question without evidence works with empty/omitted shelf
    const noEvidence = makeQuestion({ evidence: [] });
    expect(topicQuestionDigest(noEvidence)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe("option ordering", () => {
  test("places recommended first when last and keeps agent order for the rest", () => {
    const options = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(orderTopicOptions(options, "c").map((o) => o.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
  });

  test("places a recommended combining option after the options it combines", () => {
    const options = [{ id: "a" }, { id: "b" }, { id: "both" }];
    expect(
      orderTopicOptions(options, "both", { both: ["a", "b"] }).map((o) => o.id),
    ).toEqual(["a", "b", "both"]);

    // Even when agent listed the combining option first before unrelated option d
    const withExtra = [{ id: "both" }, { id: "a" }, { id: "b" }, { id: "d" }];
    expect(
      orderTopicOptions(withExtra, "both", { both: ["a", "b"] }).map(
        (o) => o.id,
      ),
    ).toEqual(["a", "b", "both", "d"]);
  });

  test("places a non-recommended combining option after the options it combines", () => {
    const options = [{ id: "both" }, { id: "a" }, { id: "b" }, { id: "c" }];
    expect(
      orderTopicOptions(options, "c", { both: ["a", "b"] }).map((o) => o.id),
    ).toEqual(["c", "a", "b", "both"]);

    // Chained combinations
    const chained = [
      { id: "all" },
      { id: "ab" },
      { id: "a" },
      { id: "b" },
      { id: "c" },
    ];
    expect(
      orderTopicOptions(chained, "all", {
        ab: ["a", "b"],
        all: ["ab", "c"],
      }).map((o) => o.id),
    ).toEqual(["a", "b", "ab", "c", "all"]);
  });
});

describe("question ordering", () => {
  test("stopped first, then due time ascending with missing last, then oldest askedAtMs", () => {
    const items = [
      { askId: "free-nodue-new", stopped: false, dueAtMs: null, askedAtMs: 50 },
      { askId: "free-due-200", stopped: false, dueAtMs: 200, askedAtMs: 10 },
      { askId: "free-nodue-old", stopped: false, dueAtMs: null, askedAtMs: 20 },
      { askId: "stop-nodue", stopped: true, dueAtMs: null, askedAtMs: 5 },
      { askId: "stop-due-300-new", stopped: true, dueAtMs: 300, askedAtMs: 40 },
      { askId: "stop-due-300-old", stopped: true, dueAtMs: 300, askedAtMs: 15 },
      { askId: "stop-due-100", stopped: true, dueAtMs: 100, askedAtMs: 99 },
      { askId: "free-due-200-old", stopped: false, dueAtMs: 200, askedAtMs: 5 },
    ];

    const ordered = orderTopicQuestions(items);
    expect(ordered.map((x) => x.askId)).toEqual([
      "stop-due-100",
      "stop-due-300-old",
      "stop-due-300-new",
      "stop-nodue",
      "free-due-200-old",
      "free-due-200",
      "free-nodue-old",
      "free-nodue-new",
    ]);

    // Tie-break on equal stopped, dueAtMs, askedAtMs uses askId
    expect(
      compareTopicQuestions(
        { askId: "a", stopped: false, dueAtMs: null, askedAtMs: 10 },
        { askId: "b", stopped: false, dueAtMs: null, askedAtMs: 10 },
      ),
    ).toBeLessThan(0);
  });
});

describe("whole-call check", () => {
  test("refuses 0 questions and 6 questions, accepts 1 to 5 valid questions", () => {
    const empty = checkAskCall([]);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.faults).toEqual([
        expect.objectContaining({ questionNumber: null, code: "empty-call" }),
      ]);
    }

    const six = Array.from({ length: 6 }, (_, i) =>
      makeQuestion({ wordingOverrides: { id: `q${i + 1}` } }),
    );
    const tooMany = checkAskCall(six);
    expect(tooMany.ok).toBe(false);
    if (!tooMany.ok) {
      expect(tooMany.faults).toEqual([
        expect.objectContaining({
          questionNumber: null,
          code: "too-many-questions",
        }),
      ]);
    }

    const five = six.slice(0, 5);
    expect(checkAskCall(five)).toEqual({ ok: true, faults: [] });
  });

  test("finds one bad question among five with its question number and refuses the whole call", () => {
    const batch = Array.from({ length: 5 }, (_, i) =>
      makeQuestion({ wordingOverrides: { id: `q${i + 1}` } }),
    );
    batch[3] = makeQuestion({
      wordingOverrides: { id: "q4" },
      links: [{ relation: "blocks", peerId: "q4" }],
    });

    const result = checkAskCall(batch);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.faults).toEqual([
        expect.objectContaining({ questionNumber: 4, code: "self-link" }),
      ]);
    }
  });

  test("refuses every named fault across multiple questions in one call", () => {
    const q1 = makeQuestion({
      wordingOverrides: { id: "q1" },
      links: [{ relation: "blocks", peerId: "q1" }],
    });
    const q2 = makeQuestion({
      wordingOverrides: { id: "q2" },
      effects: { a: "Do A.", b: "Do B.", ghost: "Does not exist." },
      evidence: [{ shelfId: "s1", version: 1, optionId: "missing" }],
      links: [{ relation: "affects", peerId: "q3", optionId: "nope" }],
    });
    const q3 = makeQuestion({
      wordingOverrides: { id: "q3" },
      combinedOptions: { a: ["a"], ghost: ["b"] },
    });

    const result = checkAskCall([q1, q2, q3]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(
        result.faults.some(
          (f) => f.questionNumber === 1 && f.code === "self-link",
        ),
      ).toBe(true);
      expect(
        result.faults.filter(
          (f) => f.questionNumber === 2 && f.code === "unknown-option",
        ).length,
      ).toBe(3);
      expect(
        result.faults.some(
          (f) => f.questionNumber === 3 && f.code === "self-combined-option",
        ),
      ).toBe(true);
      expect(
        result.faults.some(
          (f) => f.questionNumber === 3 && f.code === "unknown-option",
        ),
      ).toBe(true);
    }
  });

  test("refuses circles of blocks (2, 3, and through existing topic links) while allowing diamond DAG", () => {
    // Circle of three: q1 -> q2 -> q3 -> q1
    const tri = [
      makeQuestion({
        wordingOverrides: { id: "q1" },
        links: [{ relation: "blocks", peerId: "q2" }],
      }),
      makeQuestion({
        wordingOverrides: { id: "q2" },
        links: [{ relation: "blocks", peerId: "q3" }],
      }),
      makeQuestion({
        wordingOverrides: { id: "q3" },
        links: [{ relation: "blocks", peerId: "q1" }],
      }),
    ];
    const triResult = checkAskCall(tri);
    expect(triResult.ok).toBe(false);
    if (!triResult.ok) {
      expect(triResult.faults.map((f) => f.code)).toContain("blocks-cycle");
      expect(
        new Set(
          triResult.faults
            .filter((f) => f.code === "blocks-cycle")
            .map((f) => f.questionNumber),
        ),
      ).toEqual(new Set([1, 2, 3]));
    }

    // Circle through existing topic links: q1 -> D10 -> D11 -> q1
    const withExisting = checkAskCall(
      [
        makeQuestion({
          wordingOverrides: { id: "q1" },
          links: [{ relation: "blocks", peerId: "D10" }],
        }),
      ],
      [
        { askId: "D10", peerId: "D11" },
        { askId: "D11", peerId: "q1" },
      ],
    );
    expect(withExisting.ok).toBe(false);
    if (!withExisting.ok) {
      expect(withExisting.faults).toEqual([
        expect.objectContaining({ questionNumber: 1, code: "blocks-cycle" }),
      ]);
    }

    // Diamond DAG: q1 -> q2, q1 -> q3, q2 -> q4, q3 -> q4 (NO cycle!)
    const diamond = [
      makeQuestion({
        wordingOverrides: { id: "q1" },
        links: [
          { relation: "blocks", peerId: "q2" },
          { relation: "blocks", peerId: "q3" },
        ],
      }),
      makeQuestion({
        wordingOverrides: { id: "q2" },
        links: [{ relation: "blocks", peerId: "q4" }],
      }),
      makeQuestion({
        wordingOverrides: { id: "q3" },
        links: [{ relation: "blocks", peerId: "q4" }],
      }),
      makeQuestion({ wordingOverrides: { id: "q4" } }),
    ];
    expect(checkAskCall(diamond)).toEqual({ ok: true, faults: [] });
  });

  test("enforces exact 8 KiB wording limit counted in UTF-8 bytes (accepts 8192, refuses 8193 ASCII and multibyte)", () => {
    const emptyWording = makeWording({ alreadyDone: "x" });
    const overhead =
      Buffer.byteLength(JSON.stringify(emptyWording), "utf8") - 1;

    // Exact 8192 UTF-8 bytes (ASCII)
    const exactAscii = makeWording({
      alreadyDone: "a".repeat(MAX_QUESTION_BYTES - overhead),
    });
    expect(Buffer.byteLength(JSON.stringify(exactAscii), "utf8")).toBe(
      MAX_QUESTION_BYTES,
    );
    expect(checkAskCall([makeQuestion({ wording: exactAscii })])).toEqual({
      ok: true,
      faults: [],
    });

    // 8193 UTF-8 bytes (ASCII) -> refused
    const overAscii = makeWording({
      alreadyDone: "a".repeat(MAX_QUESTION_BYTES - overhead + 1),
    });
    expect(Buffer.byteLength(JSON.stringify(overAscii), "utf8")).toBe(
      MAX_QUESTION_BYTES + 1,
    );
    const overAsciiRes = checkAskCall([makeQuestion({ wording: overAscii })]);
    expect(overAsciiRes.ok).toBe(false);
    if (!overAsciiRes.ok) {
      expect(overAsciiRes.faults).toEqual([
        expect.objectContaining({
          questionNumber: 1,
          code: "invalid-wording",
        }),
      ]);
    }

    // Multi-byte UTF-8: each "é" is 2 UTF-8 bytes and 1 UTF-16 code unit.
    // Craft exact 8192 UTF-8 bytes and 8193 UTF-8 bytes with char length far below 8192!
    const room = MAX_QUESTION_BYTES - overhead;
    const pairs = Math.floor(room / 2);
    const rem = room % 2;
    const exactUtf8 = makeWording({
      alreadyDone: "é".repeat(pairs) + "a".repeat(rem),
    });
    expect(Buffer.byteLength(JSON.stringify(exactUtf8), "utf8")).toBe(
      MAX_QUESTION_BYTES,
    );
    expect(JSON.stringify(exactUtf8).length).toBeLessThan(MAX_QUESTION_BYTES);
    expect(checkAskCall([makeQuestion({ wording: exactUtf8 })])).toEqual({
      ok: true,
      faults: [],
    });

    const overUtf8 = makeWording({
      alreadyDone: "é".repeat(pairs) + "a".repeat(rem + 1),
    });
    expect(Buffer.byteLength(JSON.stringify(overUtf8), "utf8")).toBe(
      MAX_QUESTION_BYTES + 1,
    );
    expect(JSON.stringify(overUtf8).length).toBeLessThan(MAX_QUESTION_BYTES);
    const overUtf8Res = checkAskCall([makeQuestion({ wording: overUtf8 })]);
    expect(overUtf8Res.ok).toBe(false);
    if (!overUtf8Res.ok) {
      expect(overUtf8Res.faults).toEqual([
        expect.objectContaining({
          questionNumber: 1,
          code: "invalid-wording",
        }),
      ]);
    }
  });

  test("refuses combinedOptions cycle, missing option effect, and duplicate question id", () => {
    const qCycle = makeQuestion({
      wordingOverrides: { id: "q1" },
      combinedOptions: { a: ["b"], b: ["a"] },
    });
    const cycleRes = checkAskCall([qCycle]);
    expect(cycleRes.ok).toBe(false);
    if (!cycleRes.ok) {
      expect(
        cycleRes.faults.some((f) => f.code === "combined-option-cycle"),
      ).toBe(true);
    }

    const qMissingEff = makeQuestion({
      wordingOverrides: { id: "q1" },
      effects: { a: "Only A." },
    });
    const effRes = checkAskCall([qMissingEff]);
    expect(effRes.ok).toBe(false);
    if (!effRes.ok) {
      expect(effRes.faults).toEqual([
        expect.objectContaining({
          questionNumber: 1,
          code: "missing-option-effect",
        }),
      ]);
    }

    const dupRes = checkAskCall([
      makeQuestion({ wordingOverrides: { id: "same" } }),
      makeQuestion({ wordingOverrides: { id: "same" } }),
    ]);
    expect(dupRes.ok).toBe(false);
    if (!dupRes.ok) {
      expect(dupRes.faults).toEqual([
        expect.objectContaining({
          questionNumber: 2,
          code: "duplicate-question-id",
        }),
      ]);
    }
  });

  test("reports both self-link and unknown-option on an affects link to self", () => {
    const selfAffectsBadOpt = makeQuestion({
      wordingOverrides: { id: "q1" },
      links: [
        {
          relation: "affects",
          peerId: "q1",
          optionId: "nope",
          closes: true,
        },
      ],
    });
    const bothRes = checkAskCall([selfAffectsBadOpt]);
    expect(bothRes.ok).toBe(false);
    if (!bothRes.ok) {
      expect(bothRes.faults).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ questionNumber: 1, code: "self-link" }),
          expect.objectContaining({
            questionNumber: 1,
            code: "unknown-option",
            message: "nope",
          }),
        ]),
      );
    }
  });
});

describe("existing run-question rules unchanged across 2,000 generated questions", () => {
  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  test("questionFits, questionDigest, and framingDigest match main baseline on 2,000 generated cases", () => {
    const classes = [
      "scope",
      "next-item",
      "design",
      "naming",
      "release",
      "destructive",
      "legal",
      "copy",
      "rules",
      "custom-kind",
      "",
      "   ",
    ] as const;
    const nexts = ["pass", "hold", "person", "bad"] as const;
    const rand = mulberry32(5651);
    const pick = <T>(xs: readonly T[]): T =>
      xs[Math.floor(rand() * xs.length)] as T;

    const rows: string[] = [];
    let fitCount = 0;

    for (let i = 0; i < 2000; i++) {
      const cls = i % 11 === 0 ? pick(classes) : (classes[i % 10] ?? "scope");
      const optCount = i % 17 === 0 ? 1 : 2 + (i % 4);
      const options = Array.from({ length: optCount }, (_, j) => {
        const id = i % 23 === 0 && j === 1 ? "opt0" : `opt${j}`;
        const revRoll = (i + j) % 5;
        const opt: Record<string, unknown> = {
          id: i % 29 === 0 && j === 0 ? "bad-id!" : id,
          name:
            i % 31 === 0 && j === 1
              ? "Option 0"
              : i % 37 === 0 && j === 0
                ? "Line1\nLine2"
                : `Option ${j}`,
          summary: `Summary for option ${j} on case ${i}.`,
          pay: i % 41 === 0 && j === 0 ? [] : [`Cost ${j}`],
        };
        if (revRoll === 0 || revRoll === 1) opt.reversible = true;
        else if (revRoll === 2) opt.reversible = false;
        if ((i + j) % 3 === 0) opt.tag = `tag-${j}`;
        if ((i + j) % 4 === 0) opt.keep = [`keep-${j}`];
        if ((i + j) % 5 === 0) opt.rightWhen = `when-${j}`;
        if ((i + j) % 6 === 0) opt.obligation = `ob-${j}`;
        if ((i + j) % 7 === 0) opt.next = nexts[(i + j) % nexts.length];
        return opt;
      });
      const recommended =
        i % 19 === 0
          ? "missing"
          : ((options[i % options.length]?.id as string) ?? "opt0");

      let alreadyDone = `Done work for case ${i}.`;
      if (i % 53 === 0) alreadyDone = "a".repeat(7_600 + (i % 800));
      else if (i % 59 === 0) alreadyDone = "é".repeat(3_700 + (i % 500));
      else if (i % 61 === 0) alreadyDone = "Done \u202eoverride";
      else if (i % 67 === 0) alreadyDone = "Done \u001b[31mred";

      const questionText =
        i % 13 === 0
          ? `Statement without mark ${i}.`
          : i % 43 === 0
            ? `Multi\nline ${i}?`
            : `Should we pick option for case ${i}?`;
      const why =
        i % 47 === 0
          ? "Too short"
          : `Because option ${recommended} fits case ${i} cleanly.`;

      const record: Record<string, unknown> = {
        schema: i % 71 === 0 ? "parked-decision/v2" : "parked-decision/v1",
        class: cls,
        call: {
          id: `c${i % 9999}`,
          question: questionText,
          options,
          recommended,
          why,
        },
        steps: i % 3 === 0 ? [] : [`Step 1 for ${i}`, `Step 2 for ${i}`],
        alreadyDone,
      };
      if (i % 4 === 0)
        record.facts = [{ text: `Fact ${i}`, source: `file.ts:${i}` }];
      if (i % 5 === 0)
        record.interplay = [
          { from: `c${i % 99}`, to: `c${(i + 1) % 99}`, text: `links ${i}` },
        ];
      if (i % 6 === 0)
        record.sheet =
          i % 73 === 0
            ? "http://insecure.example/x"
            : `https://example.com/sheet/${i}`;
      if (i % 79 === 0) record.extraField = true;

      const decision = record as unknown as ParkedDecision;
      const fits = questionFits(decision);
      if (fits) fitCount++;
      rows.push(
        `${i}|${fits ? 1 : 0}|${questionDigest(decision)}|${framingDigest(decision)}`,
      );
    }

    const digest = createHash("sha256").update(rows.join("\n")).digest("hex");
    expect(fitCount).toBe(1001);
    expect(digest).toBe(
      "b3ec2e558dc228bfb6d333468f708194fef6d405d7db598c4e53ab022eb2cdcd",
    );
  });
});
