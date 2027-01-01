// Scope: the questions that agents ask in topics, as this page read them from
// the Hub, and what the person does with each: the choice, the press and what
// came of it. They outlast the Inbox page, and end with the person's access.
// One press keeps one idempotency key until its fate is known, so a lost
// reply is sent again and never answers twice.
import type {
  DecisionAnswer,
  DecisionCard,
  DecisionLater,
  DecisionListed,
  DecisionTell,
} from "@jig/protocol/decision-calls";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { randomHex, ViewerError, ViewerRefusal } from "./protocol.ts";
import type { InboxTab } from "./routes.ts";

const READ_MS = 30_000;
/** The wait after a read that a broken connection cut off. It doubles with each
 * further one, up to the usual wait. */
const AGAIN_MS = 2_000;
const UNSERVED_MS = 20 * READ_MS;
/** A press waits this long for a connection that broke off a moment ago. The
 * page's bar does not mention such a short break either. */
const HOLD_MS = 3_000;

/** One press as it was sent. Pressed again it is the same request. */
export type Press =
  | { readonly act: "answer"; readonly asked: DecisionAnswer }
  | { readonly act: DecisionTell["act"]; readonly asked: DecisionTell }
  | { readonly act: "later"; readonly asked: DecisionLater };
export type Act = Press["act"];

/** What this page holds of one question. */
export interface Draft {
  /** The version on the card, which the person reads. */
  read?: DecisionCard;
  /** What the Hub said last. */
  latest?: DecisionCard;
  absent: boolean;
  /** The question could not be read, so nothing of it stands here yet. */
  unread?: boolean;
  /** The answer the person saw on the card. A later one is never changed
   * without a look at it. */
  seen: number;
  /** The Hub's key of the chosen option. */
  pick: string | undefined;
  /** The person's own words, not sent yet. */
  words: string;
  sending: boolean;
  /** An answer of this person was refused, since another one came first. */
  late: boolean;
  /** What came of the last press, where the card itself doesn't show it. */
  said:
    | { act: Act; came: "recorded" | "unknown" | { code: string } }
    | undefined;
  /** Every press whose reply was lost and which the Hub may hold. No later
   * press may say that nothing was sent while one is here. */
  lost: readonly Press[];
  /** The number of this person's answer that says what a lost press asked for.
   * Another page of theirs may have given the same one, so the card says that
   * it is recorded, and never which press did it. */
  found: number;
  /** The press sent last, whatever came of it. */
  last?: Press;
}

/** Refusals after which the Hub holds no earlier press of the same key. They
 * say nothing of a press with another key, and the others of none at all. */
const CONCLUSIVE: ReadonlySet<string> = new Set([
  "already-consumed",
  "attempt-closed",
  "stale-revision",
]);

/** Words after a lost reply are the same press also when an answer came since.
 * With their old key the Hub takes them once. */
const isSame = (one: Press, other: Press) => {
  const but = ({ act, asked }: Press) =>
    JSON.stringify({
      ...asked,
      idempotencyKey: undefined,
      ...(act === "answer" ? {} : { answerSeen: undefined }),
    });
  return one.act === other.act && but(one) === but(other);
};

/** Whether the agent's report came before a press of the same person. The card
 * names the reported answer then, so one more press changes it. */
const isLateForReport = ({ late }: Draft, { answer }: DecisionCard) =>
  late && answer?.reported !== undefined && answer.you;

/** Whether this press gave the answer that counts. None of this page gave one
 * that the agent reported. */
function gave(
  { answerSeen, option, revision }: DecisionAnswer,
  { answer, answerNo }: DecisionCard,
): boolean {
  if (!answer?.you || answer.reported) return false;
  return (
    answerNo === answerSeen + 1 &&
    answer.option === option &&
    answer.revision === revision
  );
}

/** Whether the Hub can still take this answer, as the question stands. */
const mayLand = (asked: DecisionAnswer, card: DecisionCard) =>
  asked.answerSeen === card.answerNo && asked.revision === card.revision;

const isOlder = (card: DecisionCard, than: DecisionCard | undefined) =>
  than !== undefined &&
  (card.answerNo < than.answerNo || card.revision < than.revision);

/** The answers among the presses whose reply was lost. */
export const lostAnswers = ({ lost }: Draft): DecisionAnswer[] =>
  lost.flatMap((press) => (press.act === "answer" ? [press.asked] : []));

const isUnserved = (error: unknown) =>
  error instanceof ViewerError && error.code === "not-found";

const pickedIn = ({ answer, revision }: DecisionCard) =>
  answer?.revision === revision ? answer.option : undefined;

export const isTopicQuestion = (id: string | undefined): id is string =>
  id !== undefined && /^ask_[0-9a-f]{32}$/.test(id);

/** Whether the page shows another version than the one that stands now. */
export const isOutdated = ({ read, latest }: Draft): boolean =>
  read !== undefined &&
  latest !== undefined &&
  (read.digest !== latest.digest || read.revision !== latest.revision);

/** Whether a press can send the choice on this card. */
export function canSend(draft: Draft): boolean {
  const { read, latest, pick, seen, sending } = draft;
  if (!read?.words || !latest || !pick || sending || draft.absent) return false;
  return (
    latest.closedBy === null &&
    latest.answerNo <= seen &&
    !isOutdated(draft) &&
    pickedIn(latest) !== pick
  );
}

export class TopicQuestions {
  readonly #viewer: Pick<LiveViewer, "state" | "capacityFrom" | "change">;
  readonly #listeners = new Set<() => void>();
  readonly #drafts = new Map<string, Draft>();
  readonly #held = new Set<() => void>();
  #scopeEpoch: number;
  #listed: DecisionListed | undefined;
  #reading: AbortController | undefined;
  #readFrom = 0;
  /** Reads again when no news of the feed does. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** How many reads in a row a broken connection cut off. */
  #cutOff = 0;
  /** The last read failed, so what stands here may be old or not all. */
  unread = false;
  /** The question whose card is open. */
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
    if (
      this.#reading ||
      state.phase !== "live" ||
      state.authority?.principalKind !== "human"
    )
      return;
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

  /** What waits for this person now, in the order in which to take it. */
  waiting(tab: InboxTab = "all"): readonly DecisionCard[] {
    return this.#under(tab, false);
  }

  /** What this person put aside, which waits no less for the others. */
  aside(tab: InboxTab = "all"): readonly DecisionCard[] {
    return this.#under(tab, true);
  }

  #under(tab: InboxTab, aside: boolean): readonly DecisionCard[] {
    const { now } = this.#viewer.state;
    return tab === "tasks"
      ? []
      : (this.#listed?.waiting ?? []).filter(
          ({ laterUntilMs }) => (laterUntilMs ?? 0) > now === aside,
        );
  }

  settled(tab: InboxTab = "all"): readonly DecisionCard[] {
    return tab === "tasks" ? [] : (this.#listed?.settled ?? []);
  }

  /** The Hub can't read what was put aside, so all of it waits again. */
  get asideUnknown(): boolean {
    return this.#listed?.asideUnknown === true;
  }

  /** The Hub has the call, and gave its list to this person. */
  get served(): boolean {
    return this.#listed !== undefined;
  }

  /** How many wait for this person, also those that are not read yet. */
  get count(): number {
    return (this.#listed?.waitingInAll ?? 0) - this.aside().length;
  }

  /** Opens the card. It shows the newest version, unless the person has begun
   * to answer the one of before. */
  open(askId: string | undefined): Draft | undefined {
    if (askId === this.#open)
      return askId === undefined ? undefined : this.#draft(askId);
    this.#open = askId;
    if (askId === undefined) return undefined;
    const draft = this.#draft(askId);
    const found = this.#find(askId);
    const latest =
      found && !isOlder(found, draft.latest) ? found : draft.latest;
    const { read } = draft;
    const begun =
      draft.words !== "" ||
      draft.sending ||
      lostAnswers(draft).length > 0 ||
      (read !== undefined && draft.pick !== pickedIn(read));
    if (latest && !begun) this.#show(draft, latest);
    else if (latest) this.#take(draft, latest);
    if (!found) this.#soon();
    return draft;
  }

  #find(askId: string): DecisionCard | undefined {
    return [...(this.#listed?.waiting ?? []), ...this.settled()].find(
      (card) => card.askId === askId,
    );
  }

  #draft(askId: string): Draft {
    const held = this.#drafts.get(askId);
    if (held) return held;
    const draft: Draft = {
      absent: false,
      seen: 0,
      pick: undefined,
      words: "",
      sending: false,
      late: false,
      said: undefined,
      lost: [],
      found: 0,
    };
    this.#drafts.set(askId, draft);
    return draft;
  }

  /** Puts a version on the card as if it were opened now. */
  #show(draft: Draft, card: DecisionCard): void {
    draft.read = card;
    draft.latest = card;
    draft.absent = false;
    draft.unread = false;
    draft.seen = card.answerNo;
    draft.pick = pickedIn(card);
    draft.late = false;
    draft.said = undefined;
    this.#settle(draft, card);
  }

  /** Drops what this card settles of the presses whose reply was lost. Words
   * and requests are on no card, so they stay. *Later* has no number: it may
   * still arrive while the question is open and stands otherwise. */
  #settle(draft: Draft, card: DecisionCard): void {
    const isAside = (card.laterUntilMs ?? 0) > this.#viewer.state.now;
    draft.lost = draft.lost.filter((press) => {
      if (press.act === "answer") return mayLand(press.asked, card);
      return (
        press.act !== "later" ||
        (card.state === "open" && press.asked.later !== isAside)
      );
    });
  }

  /** What the Hub says now, beside the version that the person reads. */
  #take(draft: Draft, card: DecisionCard): void {
    if (!draft.read) {
      this.#show(draft, card);
      return;
    }
    // A list read before a press says less than the press's own receipt.
    if (isOlder(card, draft.latest)) return;
    draft.latest = card;
    draft.absent = false;
    const { answerNo } = card;
    const lost = lostAnswers(draft);
    const given = lost.find((asked) => gave(asked, card));
    const isFound = given !== undefined;
    // The card says "Recorded" only beside the option that is recorded.
    const isChosen = isFound && given.option === draft.pick;
    // More than one answer came: the lost one may have been among them.
    if (lost.some(({ answerSeen }) => answerNo > answerSeen + 1))
      draft.late = false;
    if (isFound) draft.found = answerNo;
    if (isFound && !isChosen)
      draft.late = draft.last?.act === "answer" && draft.last.asked !== given;
    // A press refused for this very answer has to be seen first.
    if ((isChosen && !draft.late) || isLateForReport(draft, card))
      draft.seen = answerNo;
    const { said } = draft;
    const mayPutAside = () => draft.lost.some(({ act }) => act === "later");
    const was = mayPutAside();
    this.#settle(draft, card);
    const isSettled =
      said?.act === "later"
        ? was && !mayPutAside()
        : said?.act === "answer" && isFound;
    if (isSettled) draft.said = undefined;
  }

  /** The person looks at the question as it stands now. */
  showNow(askId: string): void {
    const draft = this.#draft(askId);
    if (draft.latest) this.#show(draft, draft.latest);
    this.#emit();
  }

  pick(askId: string, option: string): void {
    this.#draft(askId).pick = option;
    this.#emit();
  }

  write(askId: string, words: string): void {
    this.#draft(askId).words = words;
    this.#emit();
  }

  /** Sends the choice once. A second press while it is under way does nothing,
   * and one after a lost reply repeats the same request. */
  async answer(askId: string): Promise<void> {
    const draft = this.#draft(askId);
    const { read, pick } = draft;
    if (!canSend(draft) || !read || !pick) return;
    const { revision, digest } = read;
    const fresh: DecisionAnswer = {
      askId,
      revision,
      digest,
      answerSeen: draft.seen,
      option: pick,
      idempotencyKey: randomHex(16),
    };
    await this.#send(draft, { act: "answer", asked: fresh }, async (press) => {
      const { answerNo, recordedAtMs } = await this.#call(
        "decision.answer",
        press.asked,
      );
      const { latest } = draft;
      draft.seen = answerNo;
      if (latest && latest.answerNo < answerNo)
        draft.latest = {
          ...latest,
          state: "answered",
          answerNo,
          answer: {
            answerNo,
            option: pick,
            revision,
            you: true,
            name: null,
            atMs: recordedAtMs,
            received: false,
          },
          laterUntilMs: null,
        };
      this.#leaves(askId);
      return "shown";
    });
  }

  /** What the person says instead of an answer, or that they want to hear
   * more. The question stays as it is. */
  async tell(askId: string, act: DecisionTell["act"]): Promise<void> {
    const draft = this.#draft(askId);
    const { read, latest, words } = draft;
    if (!read || draft.sending || (act === "words" && !words.trim())) return;
    const { revision, digest } = read;
    const about = {
      askId,
      revision,
      digest,
      // The card names the last answer, also one that a change has to see first.
      answerSeen: (latest ?? read).answerNo,
      idempotencyKey: randomHex(16),
    };
    const asked: DecisionTell =
      act === "words" ? { act, text: words, ...about } : { act, ...about };
    await this.#send(draft, { act, asked }, async (press) => {
      await this.#call("decision.tell", press.asked);
      if (act === "words" && draft.words === words) draft.words = "";
      return "recorded";
    });
  }

  async later(askId: string, later: boolean): Promise<void> {
    const draft = this.#draft(askId);
    if (!draft.read || draft.sending) return;
    const asked = { askId, later };
    await this.#send(draft, { act: "later", asked }, async () => {
      const { untilMs } = await this.#call("decision.later", asked);
      const put = (card: DecisionCard) =>
        card.askId === askId ? { ...card, laterUntilMs: untilMs } : card;
      if (draft.latest) draft.latest = put(draft.latest);
      if (this.#listed)
        this.#listed = {
          ...this.#listed,
          waiting: this.#listed.waiting.map(put),
        };
      return "shown";
    });
  }

  /** The question waits no more for this person, before the next read says so. */
  #leaves(askId: string): void {
    const listed = this.#listed;
    if (!listed?.waiting.some((card) => card.askId === askId)) return;
    this.#listed = {
      ...listed,
      waiting: listed.waiting.filter((card) => card.askId !== askId),
      waitingInAll: Math.max(0, listed.waitingInAll - 1),
    };
  }

  /** Sends a press. `call` says whether the card itself shows what came. */
  async #send<P extends Press>(
    draft: Draft,
    fresh: P,
    call: (press: P) => Promise<"recorded" | "shown">,
  ): Promise<void> {
    const { act } = fresh;
    const sent =
      draft.lost.find((one): one is P => isSame(one, fresh)) ?? fresh;
    // Asked anew each time: a read may settle some of them meanwhile.
    const others = () => draft.lost.filter((one) => one !== sent);
    draft.sending = true;
    draft.last = sent;
    draft.late = false;
    draft.said = undefined;
    this.#emit();
    try {
      const came = await call(sent);
      draft.said = came === "recorded" ? { act, came } : undefined;
      // One answer to what the page showed counts, and one *Later*. Each
      // message counts by itself.
      draft.lost = others().filter(
        (one) => came === "recorded" || one.act !== act,
      );
    } catch (error) {
      if (error instanceof ViewerRefusal) {
        const { code } = error;
        if (CONCLUSIVE.has(code)) draft.lost = others();
        draft.late = act === "answer" && code === "already-consumed";
        draft.said = { act, came: { code } };
      } else {
        draft.lost = [...others(), sent];
        draft.said = { act, came: "unknown" };
      }
    }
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

  async #call<N extends "decision.answer" | "decision.tell" | "decision.later">(
    kind: N,
    payload: Parameters<LiveViewer["change"]>[1] & object,
  ) {
    // The Hub compares the version and the answer that this page showed, so a
    // list that is a little behind lets no wrong press count.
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
      const open = this.#open;
      if (open !== undefined && !this.#find(open)) {
        const card = await this.#viewer
          .change("decision.list", { askId: open }, signal)
          .then(
            ({ waiting, settled }) =>
              [...settled, ...waiting].find(({ askId }) => askId === open),
            (error: unknown) => {
              if (isUnserved(error)) return undefined;
              throw error;
            },
          );
        if (signal.aborted) return;
        const draft = this.#draft(open);
        if (card) this.#take(draft, card);
        else draft.absent = true;
      }
      for (const card of [...listed.waiting, ...listed.settled]) {
        const draft = this.#drafts.get(card.askId);
        if (draft && !draft.sending) this.#take(draft, card);
      }
    } catch (error) {
      if (signal.aborted) return;
      waitMs = this.#failed(error);
    }
    this.#reading = undefined;
    this.#readFrom = this.#viewer.state.now + waitMs;
    this.#emit();
    this.sync(this.#viewer.state);
  }

  /** The whole list, whose parts the Hub gives one after the other. Until a
   * page has one, it shows the parts that it has. Undefined when aborted. */
  async #list(signal: AbortSignal): Promise<DecisionListed | undefined> {
    const isFirst = this.#listed === undefined;
    const waiting = new Map<string, DecisionCard>();
    let isAsideUnknown = false;
    let after: string | undefined;
    for (;;) {
      const { next, asideUnknown, ...part } = await this.#viewer.change(
        "decision.list",
        after === undefined ? {} : { after },
        signal,
      );
      if (signal.aborted) return undefined;
      isAsideUnknown ||= asideUnknown === true;
      for (const card of part.waiting) waiting.set(card.askId, card);
      // One of an earlier part may have been answered since.
      for (const { askId } of part.settled) waiting.delete(askId);
      const listed: DecisionListed = {
        ...part,
        waiting: [...waiting.values()],
        ...(isAsideUnknown ? { asideUnknown: true } : {}),
      };
      if (next === undefined) {
        // One that came before this place meanwhile is only in the Hub's number.
        const waitingInAll = Math.max(waiting.size, part.waitingInAll);
        return { ...listed, waitingInAll };
      }
      if (isFirst) {
        this.#listed = listed;
        this.#emit();
      }
      after = next;
    }
  }

  /** What a read that failed leaves, and how long the next one waits. */
  #failed(error: unknown): number {
    if (isUnserved(error)) {
      // A Hub without topics: ask again much later.
      this.#listed = undefined;
      this.unread = false;
      if (this.#open !== undefined) this.#draft(this.#open).absent = true;
      return UNSERVED_MS;
    }
    if (this.#viewer.state.phase !== "live") return 0;
    const isRefused = error instanceof ViewerError;
    if (!isRefused) this.#cutOff += 1;
    // One read that was cut off is made again before anybody misses it.
    if (isRefused || this.#cutOff > 1) {
      this.unread = true;
      if (this.#open !== undefined) this.#draft(this.#open).unread = true;
    }
    return isRefused
      ? READ_MS
      : Math.min(READ_MS, AGAIN_MS * 2 ** (this.#cutOff - 1));
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}
