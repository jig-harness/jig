import { describe, expect, test } from "bun:test";
import type { ParkedDecision } from "./contract/entry.ts";
import {
  MAX_ASK_BATCH,
  MAX_QUESTION_BYTES,
  readShelfCitation,
  readTopic,
  readTopicAnswer,
  readTopicLink,
  readTopicQuestion,
  readTopicTask,
  TOPIC_VALUES,
} from "./topics.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

function sampleWording(): ParkedDecision {
  return {
    schema: "parked-decision/v1",
    class: "design",
    call: {
      id: "q1",
      question: "Should the inbox use one page or two?",
      options: [
        {
          id: "one",
          name: "One page",
          summary: "Combine views into a single page.",
          pay: ["More sections on one screen."],
          reversible: true,
        },
        {
          id: "two",
          name: "Two pages",
          summary: "Keep open and history separate.",
          pay: ["Extra navigation click."],
          reversible: true,
        },
      ],
      recommended: "one",
      why: "One page keeps active choices together cleanly.",
    },
    steps: [],
    alreadyDone: "Sketched both layouts.",
  };
}

describe("stored values match the schema chapter", () => {
  test("states, policies, devices, links and schema enums match", () => {
    expect(TOPIC_VALUES.topicStates).toEqual([
      "active",
      "archived",
      "frozen",
      "deleted",
    ]);
    expect(TOPIC_VALUES.chatModes).toEqual(["off", "notice", "full"]);
    expect(TOPIC_VALUES.roles).toEqual([
      "owner",
      "may-lead",
      "member",
      "asked",
    ]);
    expect(TOPIC_VALUES.askKinds).toEqual(["decision", "task"]);
    expect(TOPIC_VALUES.askStates).toEqual([
      "open",
      "answered",
      "checking",
      "done",
      "replaced",
      "withdrawn",
      "expired",
    ]);
    expect(TOPIC_VALUES.policies).toEqual(["ordinary", "protected"]);
    expect(TOPIC_VALUES.devices).toEqual(["phone", "computer", "unstated"]);
    expect(TOPIC_VALUES.linkKinds).toEqual(["blocks", "replaces", "affects"]);
    expect(TOPIC_VALUES.answerMethods).toEqual([
      "browser",
      "chat",
      "reported",
      "machine",
    ]);
    expect(TOPIC_VALUES.taskOutcomes).toEqual([
      "confirmed",
      "not-done",
      "on-word",
    ]);
    expect(MAX_ASK_BATCH).toBe(5);
    expect(MAX_QUESTION_BYTES).toBe(8_192);
  });
});

describe("topic shape", () => {
  const validTopic = {
    topicId: "top_1",
    title: "Checkout redesign",
    owner: "github:alice",
    state: "active",
    chat: "off",
    changedAtMs: 1_700_000_000_000,
  };

  test("reads a valid topic with optional brief and endsAtMs", () => {
    const read = readTopic(validTopic);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.topicId).toBe("top_1");
      expect(read.value.endsAtMs).toBeUndefined();
    }

    const withOptional = readTopic({
      ...validTopic,
      brief: "Next act: pick one page or two.",
      endsAtMs: 1_800_000_000_000,
    });
    expect(withOptional.ok).toBe(true);

    const badBrief = readTopic({
      ...validTopic,
      brief: "x".repeat(6_001),
    });
    expect(badBrief.ok).toBe(false);
    if (!badBrief.ok) expect(badBrief.at).toBe("topic.brief");
  });

  test("refuses an unknown field with its exact place", () => {
    const read = readTopic({ ...validTopic, extraKey: 1 });
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.at).toBe("topic.extraKey");
    }
  });
});

describe("link and citation shapes", () => {
  test("accepts blocks, replaces, and affects with optional optionId/closes", () => {
    for (const relation of ["blocks", "replaces", "affects"] as const) {
      const read = readTopicLink({ relation, peerId: "D41" });
      expect(read.ok).toBe(true);
    }
    const affects = readTopicLink({
      relation: "affects",
      peerId: "D43",
      optionId: "one",
      closes: true,
    });
    expect(affects.ok).toBe(true);
  });

  test("refuses optionId or closes=true on non-affects links and unknown fields", () => {
    const badBlocksOpt = readTopicLink({
      relation: "blocks",
      peerId: "D42",
      optionId: "one",
    });
    expect(badBlocksOpt.ok).toBe(false);
    if (!badBlocksOpt.ok) expect(badBlocksOpt.at).toBe("link.optionId");

    const badReplacesCloses = readTopicLink({
      relation: "replaces",
      peerId: "D21",
      closes: true,
    });
    expect(badReplacesCloses.ok).toBe(false);
    if (!badReplacesCloses.ok) expect(badReplacesCloses.at).toBe("link.closes");

    const extra = readTopicLink({
      relation: "blocks",
      peerId: "D42",
      unexpected: "x",
    });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.at).toBe("link.unexpected");
  });

  test("reads shelf citations and refuses unknown fields", () => {
    const ok = readShelfCitation({
      shelfId: "shelf-1",
      version: 2,
      optionId: "one",
    });
    expect(ok.ok).toBe(true);

    const extra = readShelfCitation({
      shelfId: "shelf-1",
      version: 2,
      bogus: true,
    });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.at).toBe("citation.bogus");
  });
});

describe("topic question shape", () => {
  const baseQuestion = {
    wording: sampleWording(),
    assignee: "github:alice",
    holdsUp: ["#5645"],
    stopped: true,
    effects: {
      one: "Build a single combined page.",
      two: "Build separate open and history pages.",
    },
  };

  test("reads missing or null dueAtMs and device as not stated", () => {
    const omitted = readTopicQuestion(baseQuestion);
    expect(omitted.ok).toBe(true);
    if (omitted.ok) {
      expect(omitted.value.dueAtMs).toBeNull();
      expect(omitted.value.device).toBe("unstated");
      expect(omitted.value.evidence).toEqual([]);
      expect(omitted.value.links).toEqual([]);
      expect(omitted.value.combinedOptions).toEqual({});
      expect(readTopicQuestion(omitted.value)).toEqual(omitted);
    }

    const nulled = readTopicQuestion({
      ...baseQuestion,
      dueAtMs: null,
      device: null,
    });
    expect(nulled.ok).toBe(true);
    if (nulled.ok) {
      expect(nulled.value.dueAtMs).toBeNull();
      expect(nulled.value.device).toBe("unstated");
    }

    const stated = readTopicQuestion({
      ...baseQuestion,
      dueAtMs: 1_750_000_000_000,
      device: "phone",
      evidence: [{ shelfId: "shelf-1", version: 3, optionId: "one" }],
      links: [
        { relation: "blocks", peerId: "D42" },
        { relation: "affects", peerId: "D43", optionId: "one", closes: true },
      ],
      combinedOptions: { one: ["two"] },
    });
    expect(stated.ok).toBe(true);
    if (stated.ok) {
      expect(stated.value.dueAtMs).toBe(1_750_000_000_000);
      expect(stated.value.device).toBe("phone");
      expect(stated.value.links).toHaveLength(2);
      expect(stated.value.combinedOptions).toEqual({ one: ["two"] });
    }
  });

  test("is closed: refuses unknown fields at top level and nested places", () => {
    const topExtra = readTopicQuestion({
      ...baseQuestion,
      policy: "ordinary",
    });
    expect(topExtra.ok).toBe(false);
    if (!topExtra.ok) expect(topExtra.at).toBe("question.policy");

    const nestedLinkExtra = readTopicQuestion({
      ...baseQuestion,
      links: [{ relation: "blocks", peerId: "D42", extra: 1 }],
    });
    expect(nestedLinkExtra.ok).toBe(false);
    if (!nestedLinkExtra.ok) {
      expect(nestedLinkExtra.at).toBe("question.links[0].extra");
    }

    const nestedEvidenceExtra = readTopicQuestion({
      ...baseQuestion,
      evidence: [{ shelfId: "s1", version: 1, extra: "nope" }],
    });
    expect(nestedEvidenceExtra.ok).toBe(false);
    if (!nestedEvidenceExtra.ok) {
      expect(nestedEvidenceExtra.at).toBe("question.evidence[0].extra");
    }

    const badWording = readTopicQuestion({
      ...baseQuestion,
      wording: { schema: "wrong" },
    });
    expect(badWording.ok).toBe(false);
    if (!badWording.ok) expect(badWording.at).toBe("question.wording");
  });
});

describe("topic answer shape", () => {
  const validAnswer = {
    askId: "ask_1",
    revision: 1,
    contentDigest: DIGEST,
    optionId: "one",
    actor: "github:alice",
    how: "browser",
  };

  test("reads browser and reported answers and enforces reporter invariant", () => {
    const browser = readTopicAnswer(validAnswer);
    expect(browser.ok).toBe(true);

    const reported = readTopicAnswer({
      ...validAnswer,
      how: "reported",
      reporter: "session:lead-1",
      note: "Quoted from chat.",
      replacesAnswerNo: 1,
      recordedAtMs: 1_700_000_000_000,
      outcome: "on-word",
    });
    expect(reported.ok).toBe(true);

    const missingReporter = readTopicAnswer({
      ...validAnswer,
      how: "reported",
    });
    expect(missingReporter.ok).toBe(false);
    if (!missingReporter.ok) expect(missingReporter.at).toBe("answer.reporter");

    const unexpectedReporter = readTopicAnswer({
      ...validAnswer,
      how: "browser",
      reporter: "session:lead-1",
    });
    expect(unexpectedReporter.ok).toBe(false);
    if (!unexpectedReporter.ok) {
      expect(unexpectedReporter.at).toBe("answer.reporter");
    }

    const extra = readTopicAnswer({ ...validAnswer, unknownField: "x" });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.at).toBe("answer.unknownField");
  });
});

describe("topic task shape", () => {
  const validTask = {
    title: "Rotate staging webhook secret",
    steps: ["Generate new secret", "Update provider setting"],
    place: "Provider dashboard",
    minutes: 5,
    check: "Webhook delivery returns 200.",
    assignee: "github:alice",
    holdsUp: ["staging-deploy"],
    stopped: false,
  };

  test("reads missing dueAtMs and device as not stated and refuses unknown fields", () => {
    const read = readTopicTask(validTask);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.value.dueAtMs).toBeNull();
      expect(read.value.device).toBe("unstated");
      expect(read.value.evidence).toEqual([]);
      expect(read.value.links).toEqual([]);
    }

    const extra = readTopicTask({ ...validTask, extra: true });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.at).toBe("task.extra");
  });
});
