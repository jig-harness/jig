// Scope: the topics that this person may open, the one that stands open and one
// of its questions, as this page read them from the Hub. It asks again while
// the page is open. What came since then waits until the person wants to see
// it, so nothing moves under a finger, but what they may not read any more goes
// at once. Everything ends with the person's access.
import type {
  JournalEntry,
  SettledLine,
  TopicArchive,
  TopicPage,
  TopicPaged,
  TopicQuestionRecord,
  TopicsListed,
  WaitingLine,
} from "@jig/protocol/topic-page";
import { refusedWords, unknownWords } from "./decision-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { randomHex, ViewerError, ViewerRefusal } from "./protocol.ts";

const READ_MS = 30_000;
/** The wait after a read that a broken connection cut off. */
const AGAIN_MS = 2_000;
const UNSERVED_MS = 20 * READ_MS;
/** How many more pages of a part one read takes to find all that is drawn. */
const MAX_EXTRA_PAGES = 2;
const EARLIER_ARCHIVE = "Your earlier press may be recorded or not.";

type ArchivePress = {
  readonly asked: TopicArchive;
  readonly superseded?: true;
};

export type TopicLine = TopicsListed["topics"][number];
/** The two parts of a topic that are read page by page. */
export type TopicPart = "settled" | "journal";
type Viewer = Pick<LiveViewer, "state" | "capacityFrom" | "change">;

/** What the address names. */
export interface TopicPlace {
  readonly archived: boolean;
  readonly topicId: string | undefined;
  readonly question: number | undefined;
}

/** The Hub refuses to read any other address, such as one that was cut short. */
const isTopicId = (id: string) => /^topic_[0-9a-f]{32}$/.test(id);

const isAbsent = (error: unknown) =>
  error instanceof ViewerError && error.code === "not-found";

/** The parts of a topic that would move what stands below them. */
const drawnFrom = ({ title, brief, waiting, settled, journal }: TopicPage) =>
  JSON.stringify([
    title,
    brief,
    waiting.map(({ askId, question }) => [askId, question]),
    settled,
    journal,
  ]);

/** What stands at the end of a part, after which its next page begins. */
const lastOf = ({ settled, journal }: TopicPage, part: TopicPart) =>
  part === "settled"
    ? settled.entries.at(-1)?.number
    : journal?.entries.at(-1)?.revision;

/** The topic with the next page of one part. */
function joined(page: TopicPage, paged: TopicPaged): TopicPage {
  const { settled, journal } = page;
  if (paged.view === "settled") {
    const known = new Set(settled.entries.map(({ number }) => number));
    const next = paged.settled.entries.filter(
      ({ number }) => !known.has(number),
    );
    const entries: SettledLine[] = [...settled.entries, ...next];
    return { ...page, settled: { ...paged.settled, entries } };
  }
  if (paged.view === "journal" && journal) {
    const entries: JournalEntry[] = [
      ...journal.entries,
      ...paged.journal.entries,
    ];
    return { ...page, journal: { ...paged.journal, entries } };
  }
  return page;
}

/** Whether this part of the page lacks a line that is drawn. */
function lacks(page: TopicPage, part: TopicPart, drawn: TopicPage): boolean {
  if (part === "journal") {
    const noted = new Set(page.journal?.entries.map((one) => one.revision));
    return !!drawn.journal?.entries.some((one) => !noted.has(one.revision));
  }
  const known = new Set(
    [...page.waiting, ...page.settled.entries].map(({ number }) => number),
  );
  return [...drawn.waiting, ...drawn.settled.entries].some(
    ({ number }) => !known.has(number),
  );
}

/** What is shown, with only the words that the Hub still gives: a topic can
 * lose words and names without a change of its own. Undefined where the Hub
 * said nothing of a line that is shown, which may not stand then. */
function withoutErased(
  shown: TopicPage,
  latest: TopicPage,
): TopicPage | undefined {
  const settled = new Map(
    latest.settled.entries.map((entry) => [entry.number, entry]),
  );
  const asked = new Map(latest.waiting.map((line) => [line.number, line]));
  const noted = new Map(
    latest.journal?.entries.map((entry) => [entry.revision, entry.text]),
  );
  const left = <T>(words: T, now: unknown) => (now === null ? null : words);
  let isWhole = true;
  const lost = <T>(line: T): T => {
    isWhole = false;
    return line;
  };
  const page: TopicPage = {
    ...shown,
    title: left(shown.title, latest.title),
    brief: left(shown.brief, latest.brief),
    waiting: shown.waiting.map((line) => {
      const now = asked.get(line.number) ?? settled.get(line.number);
      return now
        ? { ...line, question: left(line.question, now.question) }
        : lost(line);
    }),
    settled: {
      ...shown.settled,
      entries: shown.settled.entries.map((entry) => {
        const now = settled.get(entry.number);
        // Whose answer it is and how they are called now is one line.
        return now
          ? { ...now, question: left(entry.question, now.question) }
          : lost(entry);
      }),
    },
    ...(shown.journal
      ? {
          journal: {
            ...shown.journal,
            entries: shown.journal.entries.map((entry) => {
              const now = noted.get(entry.revision);
              return now === undefined
                ? lost(entry)
                : { ...entry, text: left(entry.text, now) };
            }),
          },
        }
      : {}),
  };
  return isWhole ? page : undefined;
}

/** The lines in the order in which they stand, with what the Hub says of them
 * now. Those that the Hub lists after them follow. */
function inPlace(held: readonly TopicLine[], fresh: readonly TopicLine[]) {
  const now = new Map(fresh.map((line) => [line.topicId, line]));
  const kept = held.flatMap(({ topicId }) => now.get(topicId) ?? []);
  const known = new Set(kept.map(({ topicId }) => topicId));
  const last = fresh.findLastIndex(({ topicId }) => known.has(topicId));
  return {
    lines: [...kept, ...fresh.slice(last + 1)],
    ahead: fresh.slice(0, last + 1).filter(({ topicId }) => !known.has(topicId))
      .length,
  };
}

export class TopicPages {
  readonly #viewer: Viewer;
  readonly #changed: () => void;
  #scopeEpoch: number;
  #place: TopicPlace = {
    archived: false,
    topicId: undefined,
    question: undefined,
  };
  #reading: AbortController | undefined;
  #readFrom = 0;
  /** Reads again when no news of the feed does. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** How many reads in a row a broken connection cut off. */
  #cutOff = 0;

  /** False once a Hub said that it has no topics to show. */
  served = true;
  lines: readonly TopicLine[] | undefined;
  /** How many topics came to the top of the list since it was drawn. */
  ahead = 0;
  moreLines = false;
  archivedInAll = 0;
  #fresh: readonly TopicLine[] = [];
  #listPages = 1;

  /** The topic as it is drawn. */
  topic: TopicPage | undefined;
  /** What the Hub said of it last. */
  #latest: TopicPage | undefined;
  readonly #pages = { settled: 1, journal: 1 };
  record: TopicQuestionRecord | undefined;
  /** The Hub has no such topic, or no such question, for this person. */
  absent = false;
  /** The part whose next page is being read. */
  paging: TopicPart | "list" | undefined;
  /** The part whose next page did not come. */
  unpaged: TopicPart | "list" | undefined;
  archiving = false;
  /** The last read failed, so what stands here may be old. */
  unread = false;
  /** What came of the last press, where the page doesn't show it by itself. */
  said: string | undefined;
  /** Counts the places that were left. */
  #turn = 0;
  /** Counts the whole reads of a topic that were taken. */
  #reads = 0;
  /** Every press whose reply was lost and which the Hub may hold. */
  #lost: readonly ArchivePress[] = [];

  constructor(viewer: Viewer, changed: () => void) {
    this.#viewer = viewer;
    this.#changed = changed;
    this.#scopeEpoch = viewer.state.scopeEpoch;
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#reading?.abort();
    this.#scopeEpoch = -1;
  }

  /** The page calls this at each change of the live state, and the timer when
   * the next read is due. */
  sync(state: LiveState): void {
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.lines = undefined;
      this.archivedInAll = 0;
      this.#listFromTop();
      this.#close();
      this.#leave();
    }
    clearTimeout(this.#timer);
    if (
      this.#reading ||
      state.phase !== "live" ||
      state.authority?.principalKind !== "human"
    )
      return;
    // The page may be drawn once more from a state of some seconds ago.
    const { now } = this.#viewer.state;
    const due = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (now >= due) void this.#read();
    else
      this.#timer = setTimeout(() => this.sync(this.#viewer.state), due - now);
  }

  /** Turns to what the address names. */
  look(place: TopicPlace): void {
    const { archived, topicId, question } = this.#place;
    const same = topicId === place.topicId;
    if (same && question === place.question && archived === place.archived)
      return;
    this.#place = place;
    if (archived !== place.archived) {
      this.lines = undefined;
      this.#listFromTop();
    }
    if (!same) this.#close();
    else if (question !== place.question) {
      this.record = undefined;
      this.absent = false;
      // Nobody has the page of the topic before them now.
      if (this.#latest) this.topic = this.#latest;
    }
    this.#leave();
  }

  #listFromTop(): void {
    this.#listPages = 1;
    if (this.paging === "list") this.paging = undefined;
    if (this.unpaged === "list") this.unpaged = undefined;
  }

  #close(): void {
    this.topic = undefined;
    this.#latest = undefined;
    this.#pages.settled = 1;
    this.#pages.journal = 1;
    this.record = undefined;
    this.absent = false;
    this.said = undefined;
    if (this.unpaged !== "list") this.unpaged = undefined;
    this.#lost = [];
  }

  /** Whether the topic has more than what is drawn. */
  get hasNews(): boolean {
    return this.#latest !== undefined && this.#latest !== this.topic;
  }

  showNews(): void {
    this.topic = this.#latest;
    this.#changed();
  }

  /** A question that is drawn as waiting, as it stands now, if it still does. */
  waitingNow(askId: string): WaitingLine | undefined {
    return (this.#latest ?? this.topic)?.waiting.find(
      (question) => question.askId === askId,
    );
  }

  showNewestLines(): void {
    this.lines = this.#fresh;
    this.ahead = 0;
    this.#changed();
  }

  async moreTopics(): Promise<void> {
    if (this.paging || !this.moreLines) return;
    if (this.#viewer.state.phase !== "live") {
      this.unpaged = "list";
      this.#changed();
      return;
    }
    this.#listPages += 1;
    this.paging = "list";
    this.unpaged = undefined;
    this.soon();
  }

  async more(part: TopicPart): Promise<void> {
    const { topic } = this;
    if (this.paging || !topic?.[part]?.more) return;
    this.paging = part;
    this.unpaged = undefined;
    this.#changed();
    const paged = await this.#pageBelow(topic, part);
    if (paged === "left") return;
    this.paging = undefined;
    if (paged === undefined) this.unpaged = part;
    this.#changed();
    // What is drawn got its next page, and all of it is read once more.
    if (paged) this.soon();
  }

  /** Puts the next page of this part below what is drawn, and says whether it
   * came. An answer is dropped that began before the person left this place, or
   * before a newer read, which may have taken away words that it still has. */
  async #pageBelow(
    topic: TopicPage,
    part: TopicPart,
  ): Promise<true | undefined | "left"> {
    const turn = this.#turn;
    let from = topic;
    for (;;) {
      const read = this.#reads;
      const paged = await this.#pageAfter(from, part).catch(() => undefined);
      if (turn !== this.#turn) return "left";
      const now = this.topic;
      if (!now) {
        this.paging = undefined;
        return "left";
      }
      if (!paged) return undefined;
      const isBelow = lastOf(now, part) === lastOf(from, part);
      if (read === this.#reads && isBelow) {
        this.#pages[part] += 1;
        this.topic = joined(now, paged);
        if (this.#latest === now) this.#latest = this.topic;
        return true;
      }
      // What is drawn now may reach the end of the part already.
      if (!now[part]?.more) return true;
      from = now;
    }
  }

  /** Archives the topic, or takes it back. One press keeps its key until its
   * fate is known, so that sending it again never does it twice. */
  async archive(archived: boolean): Promise<void> {
    const { topic } = this;
    if (!topic || this.archiving || topic.role !== "owner") return;
    const { topicId } = topic;
    const earlier = this.#lost.find(
      ({ asked, superseded }) => asked.archived === archived && !superseded,
    );
    const asked = earlier?.asked ?? {
      topicId,
      archived,
      idempotencyKey: randomHex(16),
    };
    const epoch = this.#scopeEpoch;
    this.archiving = true;
    this.said = this.#lost.length ? EARLIER_ARCHIVE : undefined;
    this.#changed();
    let said: string | undefined;
    let lost: readonly ArchivePress[];
    try {
      await this.#ask("topic.archive", asked, new AbortController().signal);
      // A receipt for the opposite state cannot settle the earlier press.
      // Its old key would only return that old receipt if it did arrive.
      lost = this.#lost
        .filter((one) => one.asked.archived !== archived)
        .map((one) => ({ ...one, superseded: true as const }));
      if (lost.length) said = EARLIER_ARCHIVE;
    } catch (error) {
      // A refusal says nothing of an earlier press whose reply was lost.
      const isRefused = error instanceof ViewerRefusal;
      lost = this.#lost.filter((one) => isRefused || one !== earlier);
      said = isRefused
        ? refusedWords(error.code, "archive", lost.length ? ["archive"] : [])
        : unknownWords("archive");
      if (!isRefused) lost = [...lost, { asked }];
    }
    this.archiving = false;
    if (epoch !== this.#scopeEpoch || topicId !== this.#place.topicId) return;
    this.#lost = lost;
    this.said = said;
    this.#changed();
    this.soon();
  }

  readonly #ask: Viewer["change"] = (kind, payload, signal) =>
    this.#viewer.change(kind, payload, signal);

  /** Another place, or another person: no answer for the one before counts. */
  #leave(): void {
    this.#turn += 1;
    if (this.paging !== "list") this.paging = undefined;
    this.unread = false;
    this.#abandon();
  }

  #abandon(): void {
    this.#reading?.abort();
    this.#reading = undefined;
    this.#readFrom = 0;
  }

  /** Reads again now, also over a read whose answer may be older. */
  soon(): void {
    this.#abandon();
    this.sync(this.#viewer.state);
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    const { signal } = reading;
    this.#reading = reading;
    const { topicId: named, question } = this.#place;
    const isWhole = named && isTopicId(named) && question !== 0;
    const topicId = isWhole ? named : undefined;
    let waitMs = READ_MS;
    try {
      const [listed, page, record] = await Promise.all([
        this.#readList(signal),
        topicId === undefined ? undefined : this.#readTopic(topicId, signal),
        topicId === undefined || question === undefined
          ? undefined
          : this.#ask("topic.question", { topicId, number: question }, signal),
      ]).catch((error: unknown) => {
        if (topicId !== undefined && isAbsent(error)) return [];
        throw error;
      });
      if (signal.aborted) return;
      if (page) this.#take(page);
      this.record = record;
      this.absent = named !== undefined && !page;
      if (listed) this.#takeList(listed);
      else {
        // Whatever is absent takes the rest with it. The list alone says
        // whether this Hub has topics.
        this.#close();
        this.absent = true;
        this.#takeList(await this.#readList(signal));
      }
      this.served = true;
      this.unread = false;
      this.#cutOff = 0;
    } catch (error) {
      if (signal.aborted) return;
      waitMs = this.#failed(error);
    }
    this.#reading = undefined;
    if (this.paging === "list") this.paging = undefined;
    this.#readFrom = this.#viewer.state.now + waitMs;
    this.#changed();
    this.sync(this.#viewer.state);
  }

  /** How long the next read waits after one that failed. */
  #failed(error: unknown): number {
    if (this.paging === "list") {
      this.#listPages -= 1;
      this.unpaged = "list";
    }
    if (isAbsent(error)) {
      this.served = false;
      this.unread = false;
      this.lines = undefined;
      return UNSERVED_MS;
    }
    if (this.#viewer.state.phase !== "live") return 0;
    const isRefused = error instanceof ViewerError;
    if (!isRefused) this.#cutOff += 1;
    // One read that was cut off is made again before anybody misses it.
    this.unread ||= isRefused || this.#cutOff > 1;
    return isRefused
      ? READ_MS
      : Math.min(READ_MS, AGAIN_MS * 2 ** (this.#cutOff - 1));
  }

  /** As many pages of the list as are shown, so that a topic somebody may not
   * open any more leaves each of them. */
  async #readList(signal: AbortSignal): Promise<TopicsListed> {
    const { archived } = this.#place;
    const pages = this.#listPages;
    const topics = new Map<string, TopicLine>();
    let after: string | undefined;
    for (let page = 1; ; ) {
      const listed = await this.#ask(
        "topic.list",
        { archived, ...(after === undefined ? {} : { after }) },
        signal,
      );
      for (const line of listed.topics) topics.set(line.topicId, line);
      // One whose topics all closed meanwhile is no page.
      if (listed.topics.length) page += 1;
      after = listed.next;
      if (page > pages || after === undefined)
        return { ...listed, topics: [...topics.values()] };
    }
  }

  #takeList({ topics, next, archivedInAll }: TopicsListed): void {
    const placed = inPlace(this.lines ?? [], topics);
    this.#fresh = topics;
    this.lines = this.lines?.length ? placed.lines : topics;
    this.ahead = this.lines === topics ? 0 : placed.ahead;
    this.moreLines = next !== undefined;
    this.archivedInAll = archivedInAll;
  }

  /** The topic with as many pages of each part as are shown, and a few more
   * where new entries moved what is drawn down to them. */
  async #readTopic(topicId: string, signal: AbortSignal): Promise<TopicPage> {
    const paged = await this.#ask("topic.page", { topicId }, signal);
    if (paged.view !== "topic") throw new ViewerError("not-found");
    let page: TopicPage = paged;
    for (const part of ["settled", "journal"] as const)
      for (let at = 1; page[part]?.more; at += 1) {
        const pages = this.#pages[part];
        const drawn = this.topic?.topicId === topicId ? this.topic : undefined;
        if (at >= pages && !(drawn && lacks(page, part, drawn))) break;
        if (at >= pages + MAX_EXTRA_PAGES) break;
        page = joined(page, await this.#pageAfter(page, part, signal));
      }
    return page;
  }

  #pageAfter(
    page: TopicPage,
    part: TopicPart,
    signal = new AbortController().signal,
  ): Promise<TopicPaged> {
    const { topicId } = page;
    const after = lastOf(page, part) ?? 1;
    return this.#ask("topic.page", { topicId, more: { part, after } }, signal);
  }

  #take(page: TopicPage): void {
    const isArchived = page.state === "archived";
    if (this.#lost.some(({ asked }) => asked.archived === isArchived)) {
      // The state that the lost press asked for is there.
      this.#lost = this.#lost.filter(
        ({ asked }) => asked.archived !== isArchived,
      );
      this.said = this.#lost.length ? EARLIER_ARCHIVE : undefined;
    }
    this.#reads += 1;
    this.topic = this.#heldBack(page) ?? page;
    this.#latest = page;
  }

  /** What stays drawn while the rest of this page waits as news, if any does. */
  #heldBack(page: TopicPage): TopicPage | undefined {
    const { topic } = this;
    if (topic?.role !== page.role || topic.state !== page.state)
      return undefined;
    // Beside an open question nobody reads the topic's own page.
    if (topic.revision === page.revision || this.#place.question !== undefined)
      return undefined;
    const shown = withoutErased(topic, page);
    if (!shown || drawnFrom(shown) === drawnFrom(page)) return undefined;
    const { lead, reportedAtMs, changedAtMs } = page;
    return { ...shown, lead, reportedAtMs, changedAtMs };
  }
}
