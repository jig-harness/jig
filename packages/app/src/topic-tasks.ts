// Scope: the tasks that agents hand to this person, as this page read them from
// the Hub, and what the person does with each: the ticks, *Done* and words for
// the agent. One press keeps one idempotency key until its fate is known, so a
// lost reply is sent again and never counts twice.
//
// The rule: a card shows what the Hub's newest good read says, always. What
// this page remembers of a press only adds to that.
//
// Reads are made one after the other, and a press that ends stops the read that
// was under way. So the last read to arrive is the newest, and no card is ever
// held against another to find that out.
import type {
  TaskCard,
  TaskDone,
  TasksListed,
  TaskTell,
} from "@jig/protocol/task-calls";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { randomHex, ViewerError, ViewerRefusal } from "./protocol.ts";
import { forgetTicks, keepTicks, ticksOf } from "./task-ticks.ts";

const READ_MS = 30_000;
/** The wait after a read that a broken connection cut off. It doubles with each
 * further one, up to the usual wait. */
const AGAIN_MS = 2_000;
/** A Hub without tasks is asked again this much later. */
const UNSERVED_MS = 20 * READ_MS;
/** A press waits this long for a connection that broke off a moment ago. */
const HOLD_MS = 3_000;

/** One press as it was sent. Pressed again it is the same request. */
type Press =
  | { readonly act: "done"; readonly asked: TaskDone }
  | { readonly act: "words"; readonly asked: TaskTell };
export type TaskAct = Press["act"];

/** What came of one press, and where the task stood when it was made. What the
 * card says of it follows from that and from where the task stands now. */
export interface Said {
  readonly act: TaskAct;
  readonly came: "recorded" | "unknown" | { readonly code: string };
  readonly at: Pick<TaskCard, "state" | "closedBy" | "revision" | "doneNo">;
  /** The reply to an earlier press of this kind was missing by then. */
  readonly wasUnsure: boolean;
  /** The Hub was read again since. */
  readonly isReadSince: boolean;
}

/** What this page holds of one task. */
export interface TaskDraft {
  /** The version on the card, which the person reads. */
  read?: TaskCard;
  /** What the Hub said last. */
  latest?: TaskCard;
  absent: boolean;
  /** The last read failed, so what stands here is old, or nothing yet. */
  unread: boolean;
  ticks: ReadonlySet<number>;
  /** For the agent, and not sent yet. */
  words: string;
  sending: boolean;
  /** What came of the last press, where the card itself doesn't show it. */
  said: Said | undefined;
  /** Every press whose reply was lost and which the Hub may hold. */
  lost: readonly Press[];
}

/** Refusals after which the Hub holds no earlier press of the same key. */
const CONCLUSIVE: ReadonlySet<string> = new Set([
  "already-consumed",
  "attempt-closed",
  "stale-revision",
]);

/** What a press is about: the task as the person saw it. */
type Seen = Pick<TaskDone, "revision" | "doneSeen">;
/** Whether both are the same press. After another version or another *Done*,
 * the same words are a new message. */
const isSame = (
  { act, asked }: Press,
  other: { act: TaskAct; asked: Seen & { text?: string } },
): boolean =>
  act === other.act &&
  asked.revision === other.asked.revision &&
  asked.doneSeen === other.asked.doneSeen &&
  ("text" in asked ? asked.text : undefined) === other.asked.text;

/** The number of the last *Done* that the agent took back, or 0. */
const reopenedNo = ({ done }: TaskCard): number =>
  done?.reopened ? done.doneNo : 0;

/** Whether the words changed since the person read them. Those of a task that
 * was withdrawn don't matter any more. */
export const isReworded = ({ read, latest }: TaskDraft): boolean =>
  read !== undefined &&
  latest?.words != null &&
  (latest.state === "open" || latest.state === "done") &&
  (read.digest !== latest.digest || read.revision !== latest.revision);

/** Whether the card shows less than what stands now: other words, or no reason
 * why the task is open again. */
export const isBehind = (draft: TaskDraft): boolean =>
  isReworded(draft) ||
  (draft.read !== undefined &&
    draft.latest?.words != null &&
    draft.latest.state === "open" &&
    reopenedNo(draft.read) !== reopenedNo(draft.latest));

export const canEnd = (draft: TaskDraft): boolean =>
  !draft.sending &&
  !draft.absent &&
  draft.latest?.closedBy === null &&
  !isBehind(draft);

/** Words close nothing, so a task that is done takes them too. */
export const canTell = (draft: TaskDraft): boolean => {
  const { latest, sending, absent } = draft;
  if (!latest?.words || sending || absent || isBehind(draft)) return false;
  return latest.state === "open" || latest.state === "done";
};

/** Whether the button now repeats a press whose reply was lost. Only that is
 * sent under its old key, so only that can't count twice. */
export function isRepeat(draft: TaskDraft, act: TaskAct): boolean {
  const { latest, words, lost } = draft;
  if (!latest || !(act === "done" ? canEnd(draft) : canTell(draft)))
    return false;
  const asked = {
    revision: latest.revision,
    doneSeen: latest.doneNo,
    ...(act === "words" ? { text: words } : {}),
  };
  return lost.some((press) => isSame(press, { act, asked }));
}

const isUnserved = (error: unknown) =>
  error instanceof ViewerError && error.code === "not-found";

const ADDRESS = /^task_([0-9a-f]{32})$/;
/** How an address names a task, so that nobody takes it for a question. */
export const taskAddress = (askId: string): string =>
  askId.replace(/^ask_/, "task_");
export const taskAt = (id: string | undefined): string | undefined => {
  const [, found] = ADDRESS.exec(id ?? "") ?? [];
  return found && `ask_${found}`;
};

/** The places of each step's words. */
function placesOf(steps: readonly string[]): Map<string, number[]> {
  const places = new Map<string, number[]>();
  for (const [index, step] of steps.entries())
    places.set(step, [...(places.get(step) ?? []), index]);
  return places;
}

/** The ticks that still hold: those of steps whose words did not change. Of
 * steps with the same words each keeps its own tick. Where some of them went or
 * came, nobody can tell which, so a tick holds only if all of them had one. */
function carried({ read, ticks }: TaskDraft, card: TaskCard): Set<number> {
  const before = placesOf(read?.words?.steps ?? []);
  const now = placesOf(card.words?.steps ?? []);
  return new Set(
    [...now].flatMap(([step, places]) => {
      const old = before.get(step) ?? [];
      if (old.length === places.length)
        return places.filter((_, nth) => ticks.has(old[nth] ?? -1));
      const isAll = old.every((place) => ticks.has(place));
      return isAll && places.length < old.length ? places : [];
    }),
  );
}

export class TopicTasks {
  readonly #viewer: Pick<LiveViewer, "state" | "capacityFrom" | "change">;
  readonly #listeners = new Set<() => void>();
  readonly #drafts = new Map<string, TaskDraft>();
  readonly #held = new Set<() => void>();
  #scopeEpoch: number;
  #listed: TasksListed | undefined;
  #reading: AbortController | undefined;
  #readFrom = 0;
  /** Reads again when no news of the feed does. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** How many reads in a row a broken connection cut off. */
  #cutOff = 0;
  /** The last read failed, so what stands here may be old or not all. */
  unread = false;
  /** The task whose card is open. */
  #open: string | undefined;

  constructor(viewer: Pick<LiveViewer, "state" | "capacityFrom" | "change">) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#reading?.abort();
    this.#reading = undefined;
    this.#listeners.clear();
  }

  /** The page calls this at each change of the live state, and the timer when
   * the next read is due. */
  sync(state: LiveState): void {
    if (state.scopeEpoch !== this.#scopeEpoch) this.#forget(state.scopeEpoch);
    if (state.phase === "live") for (const go of this.#held) go();
    clearTimeout(this.#timer);
    const isPerson = state.authority?.principalKind === "human";
    if (this.#reading || state.phase !== "live" || !isPerson) return;
    const due = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (state.now >= due) void this.#read();
    else
      this.#timer = setTimeout(
        () => this.sync(this.#viewer.state),
        due - state.now,
      );
  }

  /** Another person, or another grant: nothing of before is shown. */
  #forget(scopeEpoch: number): void {
    this.#scopeEpoch = scopeEpoch;
    this.#reading?.abort();
    this.#reading = undefined;
    this.#drafts.clear();
    this.#listed = undefined;
    this.unread = false;
    this.#open = undefined;
    this.#readFrom = 0;
  }

  /** The person signed out. */
  leave(): void {
    this.#forget(this.#scopeEpoch);
    forgetTicks();
  }

  /** What waits for this person now, in the order in which to take it. */
  get waiting(): readonly TaskCard[] {
    return this.#listed?.waiting ?? [];
  }

  get settled(): readonly TaskCard[] {
    return this.#listed?.settled ?? [];
  }

  /** How many wait for this person, also those that are not read yet. */
  get count(): number {
    return this.#listed?.waitingInAll ?? 0;
  }

  /** Opens the card. It shows the newest version, unless the person has begun
   * with the one of before. */
  open(askId: string | undefined): TaskDraft | undefined {
    if (askId === undefined) {
      this.#open = undefined;
      return undefined;
    }
    const draft = this.#draft(askId);
    if (askId === this.#open) return draft;
    this.#open = askId;
    const found = this.#find(askId);
    if (found) draft.unread = this.unread;
    const latest = found ?? draft.latest;
    const begun =
      draft.words !== "" ||
      draft.sending ||
      draft.lost.length > 0 ||
      draft.ticks.size > 0;
    if (latest && !begun) this.#show(draft, latest);
    else if (latest) this.#take(draft, latest);
    if (!found) this.#soon();
    return draft;
  }

  #find(askId: string): TaskCard | undefined {
    return [...this.waiting, ...this.settled].find(
      (card) => card.askId === askId,
    );
  }

  #draft(askId: string): TaskDraft {
    const held = this.#drafts.get(askId);
    if (held) return held;
    const draft: TaskDraft = {
      absent: false,
      unread: false,
      ticks: new Set(),
      words: "",
      sending: false,
      said: undefined,
      lost: [],
    };
    this.#drafts.set(askId, draft);
    return draft;
  }

  /** Puts a version on the card as if it were opened now. */
  #show(draft: TaskDraft, card: TaskCard): void {
    draft.ticks = draft.read
      ? carried(draft, card)
      : ticksOf(card.askId, card.digest);
    if (draft.read?.digest !== card.digest)
      keepTicks(card.askId, card.digest, draft.ticks);
    draft.read = card;
    draft.latest = card;
    draft.absent = false;
    draft.said = undefined;
    this.#settle(draft, card);
  }

  /** Drops a lost *Done* that this card settles: it counts, or never can. */
  #settle(draft: TaskDraft, card: TaskCard): void {
    draft.lost = draft.lost.filter(
      ({ act, asked }) =>
        act === "words" ||
        (card.state === "open" &&
          asked.doneSeen === card.doneNo &&
          asked.revision === card.revision),
    );
  }

  /** What the Hub says now, beside the version that the person reads. */
  #take(draft: TaskDraft, card: TaskCard): void {
    if (!draft.read) {
      this.#show(draft, card);
      return;
    }
    draft.latest = card;
    draft.absent = false;
    this.#settle(draft, card);
  }

  /** The person looks at the task as it stands now. */
  showNow(askId: string): void {
    const draft = this.#draft(askId);
    if (draft.latest) this.#show(draft, draft.latest);
    this.#emit();
  }

  tick(askId: string, step: number, on: boolean): void {
    const draft = this.#draft(askId);
    if (!draft.read) return;
    const ticks = new Set(draft.ticks);
    if (on) ticks.add(step);
    else ticks.delete(step);
    draft.ticks = ticks;
    keepTicks(askId, draft.read.digest, ticks);
    this.#emit();
  }

  write(askId: string, words: string): void {
    this.#draft(askId).words = words;
    this.#emit();
  }

  /** The person's word that the task is done. A second press while it is under
   * way does nothing, and one after a lost reply repeats the same request. */
  async done(askId: string): Promise<void> {
    const draft = this.#draft(askId);
    if (!draft.read || !canEnd(draft)) return;
    const asked = this.#seen(draft.read);
    await this.#send(draft, { act: "done", asked }, async (press) => {
      const receipt = await this.#call("task.done", press.asked);
      // A read from before this receipt must not arrive after it.
      this.#reading?.abort();
      const { latest } = draft;
      if (latest && latest.doneNo < receipt.doneNo) {
        draft.latest = {
          ...latest,
          state: "done",
          closedBy: "settled",
          doneNo: receipt.doneNo,
          done: {
            doneNo: receipt.doneNo,
            revision: press.asked.revision,
            you: true,
            name: null,
            atMs: receipt.recordedAtMs,
            received: false,
            reopened: null,
          },
        };
        this.#leaves(askId);
      }
      return undefined;
    });
  }

  /** What the person writes to the agent. The task stays as it is. */
  async tell(askId: string): Promise<void> {
    const draft = this.#draft(askId);
    const { latest, words } = draft;
    if (!latest || !canTell(draft) || !words.trim()) return;
    const asked = { ...this.#seen(latest), text: words };
    await this.#send(draft, { act: "words", asked }, async (press) => {
      await this.#call("task.tell", press.asked);
      if (draft.words === words) draft.words = "";
      return "recorded";
    });
  }

  #seen({ askId, revision, digest, doneNo }: TaskCard): TaskDone {
    const idempotencyKey = randomHex(16);
    return { askId, revision, digest, doneSeen: doneNo, idempotencyKey };
  }

  /** The task waits no more, before the next read says so. */
  #leaves(askId: string): void {
    const listed = this.#listed;
    if (!listed?.waiting.some((card) => card.askId === askId)) return;
    this.#listed = {
      ...listed,
      waiting: listed.waiting.filter((card) => card.askId !== askId),
      waitingInAll: Math.max(0, listed.waitingInAll - 1),
    };
  }

  /** Sends a press. `call` says what the card itself does not show. */
  async #send<P extends Press>(
    draft: TaskDraft,
    fresh: P,
    call: (press: P) => Promise<"recorded" | undefined>,
  ): Promise<void> {
    const { act } = fresh;
    const { latest: at } = draft;
    if (!at) return;
    const wasUnsure = draft.lost.some((one) => one.act === act);
    const say = (came: Said["came"]): Said => ({
      act,
      came,
      at,
      wasUnsure,
      isReadSince: false,
    });
    const sent =
      draft.lost.find((one): one is P => isSame(one, fresh)) ?? fresh;
    // Asked anew each time: a read may settle some of them meanwhile.
    const others = () => draft.lost.filter((one) => one !== sent);
    draft.sending = true;
    draft.said = undefined;
    this.#emit();
    try {
      const came = await call(sent);
      draft.said = came && say(came);
      draft.lost = others();
    } catch (error) {
      if (error instanceof ViewerRefusal) {
        const { code } = error;
        if (CONCLUSIVE.has(code)) draft.lost = others();
        draft.said = say({ code });
      } else {
        draft.lost = [...others(), sent];
        draft.said = say("unknown");
      }
    }
    // A read during the press may have settled it already.
    if (draft.latest) this.#settle(draft, draft.latest);
    draft.sending = false;
    this.#emit();
    this.#soon();
  }

  /** Until the page is connected, or the wait is over. A press belongs to the
   * person who made it, so it ends with their access. */
  async #connected(): Promise<void> {
    const { scopeEpoch, phase } = this.#viewer.state;
    if (phase !== "live") {
      const { promise, resolve } = Promise.withResolvers<void>();
      const timer = setTimeout(resolve, HOLD_MS);
      this.#held.add(resolve);
      await promise;
      clearTimeout(timer);
      this.#held.delete(resolve);
    }
    const now = this.#viewer.state;
    if (now.kept || now.phase !== "live" || now.scopeEpoch !== scopeEpoch)
      throw new ViewerRefusal("offline");
  }

  async #call<N extends "task.done" | "task.tell">(
    kind: N,
    payload: Parameters<LiveViewer["change"]>[1] & object,
  ) {
    await this.#connected();
    return await this.#viewer.change(
      kind,
      payload as never,
      new AbortController().signal,
    );
  }

  /** Reads again now, also over a read whose answer may be older. */
  #soon(): void {
    this.#reading?.abort();
    this.#reading = undefined;
    this.#readFrom = 0;
    this.sync(this.#viewer.state);
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    const { signal } = reading;
    this.#reading = reading;
    let waitMs = READ_MS;
    try {
      const listed = await this.#list(signal);
      if (!listed) return;
      this.#listed = listed;
      this.#cutOff = 0;
      this.unread = false;
      await this.#readOpen(signal);
      if (signal.aborted) return;
      if (this.#open !== undefined) this.#draft(this.#open).unread = false;
      for (const card of [...listed.waiting, ...listed.settled]) {
        const draft = this.#drafts.get(card.askId);
        if (draft) this.#take(draft, card);
      }
      for (const draft of this.#drafts.values())
        if (draft.said) draft.said = { ...draft.said, isReadSince: true };
    } catch (error) {
      if (signal.aborted) return;
      waitMs = this.#failed(error);
    }
    this.#reading = undefined;
    this.#readFrom = this.#viewer.state.now + waitMs;
    this.#emit();
    this.sync(this.#viewer.state);
  }

  /** The open card, where the list does not hold it any more. */
  async #readOpen(signal: AbortSignal): Promise<void> {
    const askId = this.#open;
    if (askId === undefined || this.#find(askId)) return;
    let card: TaskCard | undefined;
    try {
      const { waiting, settled } = await this.#viewer.change(
        "task.list",
        { askId },
        signal,
      );
      card = [...settled, ...waiting].find((one) => one.askId === askId);
    } catch (error) {
      if (!isUnserved(error)) throw error;
    }
    if (signal.aborted) return;
    const draft = this.#draft(askId);
    if (card) this.#take(draft, card);
    else draft.absent = true;
  }

  /** The whole list, whose parts the Hub gives one after the other. Undefined
   * when aborted. */
  async #list(signal: AbortSignal): Promise<TasksListed | undefined> {
    const waiting = new Map<string, TaskCard>();
    let after: string | undefined;
    for (;;) {
      const { next, ...part } = await this.#viewer.change(
        "task.list",
        after === undefined ? {} : { after },
        signal,
      );
      if (signal.aborted) return undefined;
      for (const card of part.waiting) waiting.set(card.askId, card);
      // One of an earlier part may be done since.
      for (const { askId } of part.settled) waiting.delete(askId);
      if (next === undefined)
        return {
          ...part,
          waiting: [...waiting.values()],
          // One that came before this place meanwhile is only in the number.
          waitingInAll: Math.max(waiting.size, part.waitingInAll),
        };
      after = next;
    }
  }

  /** What a read that failed leaves, and how long the next one waits. */
  #failed(error: unknown): number {
    const open = this.#open === undefined ? undefined : this.#draft(this.#open);
    if (isUnserved(error)) {
      this.#listed = undefined;
      this.unread = false;
      if (open) open.absent = true;
      return UNSERVED_MS;
    }
    if (this.#viewer.state.phase !== "live") return 0;
    const isRefused = error instanceof ViewerError;
    if (!isRefused) this.#cutOff += 1;
    // One read that was cut off is made again before anybody misses it.
    if (isRefused || this.#cutOff > 1) {
      this.unread = true;
      if (open) open.unread = true;
    }
    return isRefused
      ? READ_MS
      : Math.min(READ_MS, AGAIN_MS * 2 ** (this.#cutOff - 1));
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
