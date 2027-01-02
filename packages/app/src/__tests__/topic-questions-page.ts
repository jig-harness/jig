// A page with agents' questions whose Hub answers what a test says.
import type {
  DecisionAnswer,
  DecisionCard,
  DecisionListed,
} from "@jig/protocol/decision-calls";
import { statusWords } from "../decision-words.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import type { ViewerError } from "../protocol.ts";
import type { DecisionPresses } from "../decision-presses.ts";
import { TopicQuestions } from "../topic-questions.ts";

export const NOW = Date.UTC(2026, 11, 31, 9);
export const askId = `ask_${"1".repeat(32)}`;
const digest = `sha256:${"a".repeat(64)}`;
const option = (id: string, name: string) => ({
  id,
  name,
  summary: `${name}.`,
  pay: ["Some work."],
  reversible: true,
});
export const card: DecisionCard = {
  askId,
  revision: 1,
  digest,
  topicId: `topic_${"2".repeat(32)}`,
  topicTitle: "The report",
  number: 1,
  state: "open",
  policy: "ordinary",
  stopped: false,
  dueAtMs: null,
  askedAtMs: NOW - 60_000,
  device: "unstated",
  closedBy: null,
  answerNo: 0,
  answer: null,
  cited: 0,
  laterUntilMs: null,
  words: {
    wording: {
      schema: "parked-decision/v1",
      class: "design",
      call: {
        id: "Q1",
        question: "One page or two?",
        options: [option("b", "One page"), option("a", "Two pages")],
        recommended: "b",
        why: "It is shorter.",
      },
      steps: [],
      alreadyDone: "Both are drawn.",
    },
    holdsUp: [],
    combinedOptions: {},
    effects: { a: "Two are built.", b: "One is built." },
    act: null,
    optionKeys: { o1: "b", o2: "a" },
  },
};
export const answered = (
  answerNo: number,
  you: boolean,
  key = "o1",
  received = false,
): DecisionCard => ({
  ...card,
  state: "answered",
  answerNo,
  answer: {
    answerNo,
    option: key,
    revision: 1,
    you,
    name: you ? null : "Sam",
    atMs: NOW,
    received,
  },
});
export const hubLists = (
  waiting: DecisionCard[],
  settled: DecisionCard[] = [],
): DecisionListed => ({
  serverTimeMs: NOW,
  waiting,
  waitingInAll: waiting.length,
  settled,
});

/** A page whose Hub lists `list` and does `press` with each press. */
export function pageOf(
  press: (kind: string, payload: object) => Promise<object>,
  presses?: DecisionPresses,
) {
  const hub: {
    list: DecisionListed;
    /** The parts by the mark with which each begins, instead of `list`. */
    parts?: Readonly<Record<string, DecisionListed>>;
    reads: number;
    cut: number;
    /** What the Hub answers a read with, instead of the list. */
    fails?: ViewerError | undefined;
  } = { list: hubLists([card]), reads: 0, cut: 0 };
  let state = {
    scopeEpoch: 1,
    phase: "live",
    now: NOW,
    authority: { principalKind: "human" },
  } as LiveState;
  const sent: { kind: string; payload: DecisionAnswer }[] = [];
  const viewer = {
    get state() {
      return state;
    },
    capacityFrom: 0,
    change: (kind: string, payload: DecisionAnswer) => {
      if (kind === "decision.list") {
        hub.reads += 1;
        if (hub.cut > 0) {
          hub.cut -= 1;
          return Promise.reject(new TypeError("Failed to fetch"));
        }
        if (hub.fails) return Promise.reject(hub.fails);
        const { after = "" } = payload as { after?: string };
        return Promise.resolve(hub.parts?.[after] ?? hub.list);
      }
      sent.push({ kind, payload });
      return press(kind, payload);
    },
  } as unknown as LiveViewer;
  const topics = new TopicQuestions(viewer, presses);
  return {
    hub,
    sent,
    topics,
    get state() {
      return state;
    },
    /** Time that goes by without any news. */
    pass(ms: number) {
      state = { ...state, now: state.now + ms };
    },
    async live(changed: Partial<LiveState> = {}, afterMs = 60_000) {
      state = { ...state, now: state.now + afterMs, ...changed };
      topics.sync(state);
      await Bun.sleep(0);
    },
  };
}
export const receipt = { askId, answerNo: 1, changes: null, recordedAtMs: NOW };
export const said = (page: ReturnType<typeof pageOf>) => {
  const draft = page.topics.open(askId);
  if (!draft) throw new Error("no card");
  return statusWords(draft, NOW + 60_000);
};
