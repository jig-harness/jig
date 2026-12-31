// Scope: a Hub with one task, and a page that shows it. The Hub keeps what
// really arrived of each press, so a test can hold the card's words against it.
import type { TaskCard, TaskTell } from "@jig/protocol/task-calls";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { ViewerRefusal } from "../protocol.ts";
import { taskStatus } from "../task-words.ts";
import { canEnd, canTell, type TaskAct, TopicTasks } from "../topic-tasks.ts";

const NOW = Date.UTC(2026, 11, 31, 9);
export const askId = `ask_${"7".repeat(32)}`;
const WORDS = "The vault is down.";

/** What becomes of a press on its way. */
export type Fate =
  | "arrives"
  | "reply-lost"
  | "request-lost"
  | "busy"
  | "offline"
  /** The page hears nothing, and the Hub gets it later. */
  | "late"
  /** The reply comes, or is lost, only when the press is let go. */
  | "slow"
  | "slow-lost";
export type Press = readonly [act: TaskAct, fate: Fate];
/** Where the task stands. */
export type Stand = Pick<
  TaskCard,
  "state" | "closedBy" | "revision" | "doneNo" | "done"
> & { readonly isErased: boolean };
/** The last press of one kind: its key, if it was sent at all. */
interface Last {
  readonly seen: number;
  key?: string;
}
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** `isReopened`: the agent took one *Done* back before the page was opened. */
export function world({ isReopened = false } = {}) {
  const hub: Mutable<Stand> & {
    readonly dones: Map<string, number>;
    readonly words: Map<string, string>;
  } = {
    state: "open",
    closedBy: null,
    revision: 1,
    doneNo: 0,
    done: null,
    isErased: false,
    dones: new Map(),
    words: new Map(),
  };
  const stand = (): Stand => {
    const { state, closedBy, revision, doneNo, done, isErased } = hub;
    return { state, closedBy, revision, doneNo, done, isErased };
  };
  const last: Partial<Record<TaskAct, Last>> = {};
  /** The presses whose reply the page got. */
  const answered = new Set<string>();
  /** Those that the Hub holds and whose reply was lost at least once. */
  const unheard: { act: TaskAct; key: string; seen: number }[] = [];
  /** What the page heard of the Hub last: the newest read, and a receipt. */
  let heard: { asked: number; stand: Stand } | undefined;
  let asked = 0;
  let isLastGood = false;
  const late: (() => void)[] = [];
  const slow: (() => void)[] = [];
  /** Replies to reads that are on their way, the oldest first. */
  const reads: (() => void)[] = [];
  let isHeld = false;
  let fate: Fate = "arrives";
  let isReadable = true;
  let state = {
    scopeEpoch: 1,
    phase: "live",
    now: NOW,
    authority: { principalKind: "human" },
  } as LiveState;
  const card = (): TaskCard => ({
    askId,
    revision: hub.revision,
    digest: `sha256:${String(hub.revision).repeat(64).slice(0, 64)}`,
    topicId: `topic_${"2".repeat(32)}`,
    topicTitle: "The report",
    number: 1,
    state: hub.state,
    stopped: false,
    dueAtMs: null,
    askedAtMs: NOW - 60_000,
    device: "unstated",
    closedBy: hub.closedBy,
    doneNo: hub.doneNo,
    done: hub.done,
    blocks: [],
    words: hub.isErased
      ? null
      : { title: "Change the key", steps: [`Press ${hub.revision}.`] },
  });
  const counts = (you: boolean) => {
    hub.doneNo += 1;
    hub.state = "done";
    hub.closedBy = "settled";
    hub.done = {
      doneNo: hub.doneNo,
      revision: hub.revision,
      you,
      name: you ? null : "Bob",
      atMs: NOW,
      received: false,
      reopened: null,
    };
  };
  const reopens = () => {
    if (hub.isErased || hub.state === "withdrawn") return;
    if (hub.state !== "done") counts(true);
    hub.state = "open";
    hub.closedBy = null;
    if (hub.done)
      hub.done = { ...hub.done, reopened: { atMs: NOW, reason: "Not so." } };
  };
  /** As the store does it: an earlier receipt comes before every refusal. */
  function takes(kind: string, asked: TaskTell) {
    const { idempotencyKey: key, revision, doneSeen, text } = asked;
    const earlier = kind === "task.done" ? hub.dones : hub.words;
    if (!earlier.has(key)) {
      if (hub.isErased || hub.state === "withdrawn")
        throw new ViewerRefusal("attempt-closed");
      if (revision !== hub.revision) throw new ViewerRefusal("stale-revision");
      if (kind === "task.done" && hub.state === "done")
        throw new ViewerRefusal("already-consumed");
      if (doneSeen !== hub.doneNo) throw new ViewerRefusal("stale-revision");
      if (kind === "task.done" && hub.closedBy === "waits")
        throw new ViewerRefusal("exclusivity-held");
      if (kind === "task.done") {
        counts(true);
        hub.dones.set(key, hub.doneNo);
      } else hub.words.set(key, text);
    }
    return { askId, doneNo: hub.dones.get(key), recordedAtMs: NOW };
  }
  const list = () => {
    const isOpen = hub.state === "open" && hub.closedBy === null;
    return {
      serverTimeMs: NOW,
      waiting: isOpen ? [card()] : [],
      waitingInAll: isOpen ? 1 : 0,
      settled: isOpen ? [] : [card()],
    };
  };
  const held = (queue: (() => void)[]) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    queue.push(resolve);
    return promise;
  };
  if (isReopened) reopens();
  const viewer = {
    get state() {
      return state;
    },
    capacityFrom: 0,
    change: async (kind: string, payload: TaskTell, signal: AbortSignal) => {
      if (kind === "task.list") {
        if (!isReadable) {
          isLastGood = false;
          throw new Error("cut off");
        }
        // What the Hub said when it was asked, however long the reply takes.
        const said = list();
        asked += 1;
        const now = { asked, stand: stand() };
        if (isHeld) await held(reads);
        // One that the page gave up reaches it all the same in this test.
        if (!signal.aborted && now.asked > (heard?.asked ?? 0)) {
          heard = now;
          isLastGood = true;
        }
        return said;
      }
      const act: TaskAct = kind === "task.done" ? "done" : "words";
      const { idempotencyKey: key, doneSeen: seen } = payload;
      last[act] = { seen, key };
      const way = fate;
      if (way === "busy") throw new ViewerRefusal("hub-busy");
      if (way === "late")
        late.push(() => {
          try {
            takes(kind, payload);
            unheard.push({ act, key, seen });
          } catch (error) {
            if (!(error instanceof ViewerRefusal)) throw error;
          }
        });
      if (way === "late" || way === "request-lost") throw new Error("cut off");
      const receipt = takes(kind, payload);
      if (way.startsWith("slow")) await held(slow);
      if (way === "reply-lost" || way === "slow-lost") {
        unheard.push({ act, key, seen });
        throw new Error("cut off");
      }
      const { doneNo } = receipt;
      answered.add(key);
      if (heard && doneNo !== undefined && doneNo > heard.stand.doneNo)
        heard.stand = {
          ...heard.stand,
          state: "done",
          closedBy: "settled",
          doneNo,
          done: {
            doneNo,
            revision: payload.revision,
            you: true,
            name: null,
            atMs: NOW,
            received: false,
            reopened: null,
          },
        };
      return receipt;
    },
  } as unknown as LiveViewer;
  const tasks = new TopicTasks(viewer);
  const settled = () => Bun.sleep(0);
  const moves = (changed: Partial<LiveState>) => {
    state = { ...state, now: state.now + 60_000, ...changed };
    tasks.sync(state);
    return settled();
  };
  const all = (queue: (() => void)[]) => {
    for (const go of queue.splice(0)) go();
    return settled();
  };
  return {
    hub,
    tasks,
    /** How many *Done* came before this page. */
    before: hub.doneNo,
    last,
    /** Whether the Hub holds such a press and the page never heard of it. */
    isUnheard: (act: TaskAct, seen: number | undefined) =>
      unheard.some(
        (one) =>
          one.act === act &&
          !answered.has(one.key) &&
          (act === "words" || one.seen === seen),
      ),
    heard: () => heard?.stand,
    isLastGood: () => isLastGood,
    counts,
    reopens,
    connects(phase: "live" | "offline", readable = true) {
      isReadable = readable;
      return moves({ phase });
    },
    async press([act, next]: Press, text = WORDS) {
      fate = next;
      const { phase } = state;
      if (next === "offline") state = { ...state, phase: "offline" };
      if (act === "words") tasks.write(askId, text);
      const draft = this.draft();
      if (act === "done" ? canEnd(draft) : canTell(draft))
        last[act] = { seen: draft.latest?.doneNo ?? 0 };
      const pressed = act === "done" ? tasks.done(askId) : tasks.tell(askId);
      if (next.startsWith("slow")) void pressed;
      else await pressed;
      await settled();
      fate = "arrives";
      state = { ...state, phase };
      await settled();
    },
    /** The next reads get their reply only when they are let go. */
    holdsReads(holds: boolean) {
      isHeld = holds;
    },
    letReadsGo: () => all(reads),
    letPressesLand: () => all(slow),
    /** Both replies come in the same moment. */
    letBothGo: () => {
      void all(reads);
      return all(slow);
    },
    letLateOnesArrive: () => all(late),
    draft() {
      const draft = tasks.open(askId);
      if (!draft) throw new Error("no card");
      return draft;
    },
    says() {
      return taskStatus(this.draft(), NOW);
    },
  };
}
export type World = ReturnType<typeof world>;

/** Erased words never come back. */
const open = ({ hub }: World) => hub.state === "open" && !hub.isErased;
/** What becomes of the task while the person looks at it, where it can. */
export const EVENTS = {
  "stays as it is": () => undefined,
  "is done on another device": (at) => {
    if (open(at)) at.counts(true);
  },
  "is done by somebody else": (at) => {
    if (open(at)) at.counts(false);
  },
  "is opened again": (at) => {
    at.reopens();
  },
  "is opened again in other words": (at) => {
    at.reopens();
    at.hub.revision += 1;
  },
  "gets other words": (at) => {
    if (open(at)) at.hub.revision += 1;
  },
  "is withdrawn": (at) => {
    if (open(at))
      Object.assign(at.hub, { state: "withdrawn", closedBy: "settled" });
  },
  "waits for something": (at) => {
    if (open(at)) at.hub.closedBy = "waits";
  },
  "loses its words": ({ hub }) => {
    hub.isErased = true;
    if (hub.state === "open") hub.closedBy = "erased";
  },
} satisfies Readonly<Record<string, (at: World) => void>>;

/** How the card begins for where the Hub's task stands, by the Hub alone. */
export function standing({ state, closedBy, done }: Stand): RegExp {
  if (state === "done")
    return done?.you
      ? /^Done, on your word, [^.]+\. The agent has not received it yet\./
      : /^Done, on the word of Bob, [^.]+\. The agent has not received it yet\./;
  if (closedBy === "erased")
    return /^The words of this task are not shown any more\./;
  if (state === "withdrawn") return /^The agent withdrew this task\./;
  if (closedBy === "waits")
    return /^This task waits for something else first\./;
  return done?.reopened ? /^Open again since [^.]+\./ : /^Waits for you\./;
}

/** A press waits three seconds for a connection. Here that is over at once.
 * The answer puts the real clock back. */
export function withoutHolds(): () => void {
  const waits = globalThis.setTimeout;
  globalThis.setTimeout = ((go: () => void, ms?: number) =>
    waits(go, ms === 3_000 ? 0 : ms)) as typeof setTimeout;
  return () => {
    globalThis.setTimeout = waits;
  };
}
