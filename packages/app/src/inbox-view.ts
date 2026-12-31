// Scope: the Inbox. Under each tab, questions come first and then the other
// items in priority order (escalated writes, publications waiting for approval,
// handed-off rounds and follow-ups, then remaining items). Pull requests and
// the answers sent from this page stand apart.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, notice, paint, replaceWithFocus, timestamp } from "./dom.ts";
import { icon } from "./icons.ts";
import { asksHub, endedText, mayAnswer, stillHeld } from "./hub-question.ts";
import {
  answerReceipt,
  cardHead,
  type Entry,
  entryRow,
  evidence,
  leftCard,
  optionField,
  type Origin,
  originOf,
  receipt,
  reported,
  stageOf,
  stageText,
} from "./inbox-card.ts";
import { InboxCoverage } from "./inbox-coverage.ts";
import { groupSections, type Listed } from "./inbox-groups.ts";
import { DecisionPanel } from "./decision-panel.ts";
import { questionRow } from "./decision-parts.ts";
import { countWaiting, isIn, isPartial, placeOf } from "./inbox-kinds.ts";
import { InboxMessages } from "./inbox-messages.ts";
import { InboxOrder, nowFor, pullOf, rowOf } from "./inbox-order.ts";
import { itemIsSettled, theirItems, waitingItems } from "./inbox-pulls.ts";
import { InboxSettlement, mayPress, pressOf } from "./inbox-settle.ts";
import { InboxTabs } from "./inbox-tabs.ts";
import {
  mergeWithheld,
  nextOf,
  titleOf,
  whyOf,
  withheldTitleOf,
} from "./inbox-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { MergesAsked } from "./merges-asked.ts";
import { answerRepo, type PersonalWrites } from "./personal-write.ts";
import { prose, revealProse } from "./prose.ts";
import { type HubPause, pauseText } from "./pause-words.ts";
import { QuestionOffer } from "./question-offer.ts";
import { QuestionPanel } from "./question-panel.ts";
import { inboxHref, type InboxTab } from "./routes.ts";
import { SendPanel } from "./send-panel.ts";
import { type SentAnswer, SentAnswers } from "./sent-answers.ts";
import { stable } from "./stable.ts";
import { answerable, IN_WORDS, orderedOptions } from "./structured-answer.ts";
import { behindBaseLine, decisionsLine } from "./unasked-lines.ts";
import { unaskedWork } from "./unasked-work.ts";
import {
  firstFromTopic,
  holds,
  isFromTopic,
  isUnread,
  TaskPanel,
  taskRows,
} from "./task-panel.ts";
import type { TopicQuestions } from "./topic-questions.ts";
import { taskAt, type TopicTasks } from "./topic-tasks.ts";
import { deviceNow } from "./wall-time.ts";
import { hostText } from "./work-detail.ts";

const NOTE_LABEL = "Note (optional, public)";
const WORDS_LABEL = "Your answer (public)";
const PENDING =
  "Waiting for Jig to report what happened next. This shows only that GitHub has the answer.";
const INBOX_TRUNCATED = "inbox:truncated";
const UNCONFIRMED_NOTICE =
  "Saved on this device. Waiting for Jig to confirm whether this item still waits for you.";

const NO_ACCESS =
  "Your access does not allow this here. Someone who may act on this repository has to.";

/** A press the Hub recorded from this page. It is a receipt once the item has
 * left the list, for as long as the page is open. */
type Pressed = {
  readonly item: ViewerInboxItem;
  /** What the button said. */
  readonly press: string;
  readonly atMs: number;
  left?: boolean;
};

/** The Hub is paused and can store no item about it, so this stands for one. */
const pauseCard = (pause: HubPause): HTMLElement =>
  h(
    "section",
    "jig-pause",
    h("h2", "eyebrow inbox-group", icon("warning", 15), "Jig is paused"),
    notice(pauseText(pause)),
  );

/** What decides how the open card ends: its controls, or what became of it. */
type Standing = {
  readonly kept: boolean;
  readonly may: boolean;
  /** It no longer waits: it was settled from this page, or it ended. */
  readonly over: boolean;
};

/** What exactly an item stands for now. Its ID outlives a revised preview or
 * newer evidence. */
const occurrenceIn = ({ occurrenceId, inboxId }: ViewerInboxItem): string =>
  occurrenceId ?? inboxId;

/** What a card is drawn from. An action's age moves with each check of the same
 * evidence, which must not close a confirmation that is open on the card. */
const drawnFrom = (item: ViewerInboxItem): string =>
  stable(
    item.category === "needs-decision" ? item : { ...item, createdAtMs: 0 },
  );

/** An answer the Hub has, or may have, as its line under Recent outcomes. */
function answerEntry({ item, fate }: SentAnswer): Entry {
  if (fate.state !== "recorded") return { item, stage: "Outcome unknown" };
  return { item, stage: fate.attempt === undefined ? "Answered" : "Acted" };
}

/** A line under Recent outcomes, and when this page sent what it tells of. */
type Told = { readonly entry: Entry; readonly atMs: number };

export class InboxView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  /** Where the list of pull requests stands under Merges. It opens them
   * itself, beside the list. */
  readonly merges = h("div", "inbox-merges");
  readonly #writes: PersonalWrites;
  readonly #send: SendPanel;
  readonly #settlement: InboxSettlement | undefined;
  readonly #answers: SentAnswers | undefined;
  readonly #question: QuestionPanel | undefined;
  readonly #messages: InboxMessages | undefined;
  readonly #topics: TopicQuestions | undefined;
  readonly #tasks: TopicTasks | undefined;
  readonly #task: TaskPanel | undefined;
  readonly #questionOffer: QuestionOffer | undefined;
  readonly #decision: DecisionPanel | undefined;
  readonly #unsubscribe: (() => void) | undefined;
  readonly #pressed = new Map<string, Pressed>();
  #state: LiveState;
  #route: {
    selected?: string | undefined;
    opensFirst: boolean;
    tab: InboxTab;
  } = { opensFirst: false, tab: "all" };
  readonly #tabs = new InboxTabs();
  /** The tab that is shown, which holds the item in the address. */
  #tab: InboxTab = "all";
  /** The person chose, typed or pressed something on the open card. */
  #touched = false;
  #item: ViewerInboxItem | undefined;
  /** The item that stands open without a choice, kept while it is here so
   * that an answer's receipt is not replaced by the next item. */
  #first: string | undefined;
  /** The same for a question or a task from a topic. */
  #firstAsk: string | undefined;
  /** The Hub has sent a framed question in the current scope epoch. One that
   * sends none at all does not cover structured questions yet. */
  #asks = false;
  #scopeEpoch = 0;
  readonly #top = h("div", "detail-top");
  readonly #back = link("← Inbox", inboxHref(), "detail-back");
  readonly #stage = h("span", "");
  readonly #draft = h("span", "muted inbox-draft", "Draft from Decisions");
  readonly #listCoverage = new InboxCoverage();
  readonly #cardCoverage = new InboxCoverage();
  readonly #origin = h("div", "inbox-origin");
  readonly #receipt = h("div", "inbox-receipt");
  readonly #ask = h("div", "inbox-ask");
  readonly #guidance = h("p", "muted inbox-guidance");
  #optionId: string | undefined;
  #note = h("input");
  #noteLabel = h("span");
  #cardKey = "";

  readonly #order = new InboxOrder();
  /** The merges asked for on any page of the dashboard. */
  readonly #asked: MergesAsked;

  /** `answers` outlive this page of the Inbox where the caller keeps them. */
  constructor(
    state: LiveState,
    writes: PersonalWrites,
    viewer?: LiveViewer,
    answers = viewer && new SentAnswers(viewer),
    topics?: TopicQuestions,
    tasks?: TopicTasks,
    asked = new MergesAsked(),
  ) {
    this.#asked = asked;
    this.#state = state;
    this.#scopeEpoch = state.scopeEpoch;
    this.#writes = writes;
    this.#send = new SendPanel(writes);
    this.#answers = answers;
    this.#question = answers && new QuestionPanel(answers);
    this.#messages =
      viewer &&
      new InboxMessages(viewer, (questions) =>
        this.#listCoverage.computerQuestions(questions),
      );
    this.#topics = topics;
    this.#tasks = tasks;
    this.#task = tasks && new TaskPanel(tasks);
    this.#questionOffer =
      viewer &&
      topics &&
      new QuestionOffer(viewer, (line) => this.#listCoverage.offer(line));
    this.#decision = topics && new DecisionPanel(topics);
    this.#unsubscribe = answers?.subscribe(() => this.#again());
    this.#settlement =
      viewer &&
      new InboxSettlement(
        viewer,
        (workId, press, said = press) => {
          const item = this.#item;
          if (item?.workId !== workId || pressOf(item) !== press) return;
          this.#pressed.set(item.inboxId, {
            item,
            press: said,
            atMs: deviceNow(),
          });
          // The feed may have dropped the item before this reply, and may have
          // nothing more to say. The control finishes its own step first.
          queueMicrotask(() => {
            if (this.#item === item) this.#again();
          });
        },
        () => this.#guide(),
        asked,
      );
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Inbox item");
    this.#back.dataset.focus = "close-detail";
    this.#tabs.root.append(this.#listCoverage.root);
    this.#cardCoverage.root.classList.add("inbox-card-coverage");
    const touch = () => {
      this.#touched = true;
    };
    this.detail.addEventListener("input", touch);
    this.detail.addEventListener("change", () => {
      touch();
      this.#markDraft(this.#item);
    });
    this.detail.addEventListener("click", ({ target }) => {
      if (target instanceof HTMLElement && target.closest("button")) touch();
    });
  }

  #again(): void {
    const { selected, opensFirst, tab } = this.#route;
    this.update(this.#state, selected, opensFirst, tab);
  }

  /** Where the focus goes when only the tab changed. */
  focusTab(): void {
    this.#tabs.focus();
  }

  /** The visible tab can be All if the link named a tab outside the item. */
  get tab(): InboxTab {
    return this.#tab;
  }

  update(
    state: LiveState,
    selected: string | undefined,
    opensFirst = false,
    tab: InboxTab = "all",
  ): void {
    this.#state = state;
    this.#route = { selected, opensFirst, tab };
    const sameScope = state.scopeEpoch === this.#scopeEpoch;
    if (!sameScope) this.#forget(state.scopeEpoch);
    const kept = Boolean(state.kept);
    this.#answers?.sync(state);
    const { all, pending } = this.#items(state, sameScope);
    this.#asks ||= all.some(({ category }) => category === "needs-decision");
    const open = this.#open(all, kept);
    // A question asked again or reworded takes its card back from the old answer.
    const asked = new Map(
      open.map(({ item }) => [item.inboxId, occurrenceIn(item)]),
    );
    const outcomes = this.#outcomes(asked);
    const degradedAll = state.view?.health.degradedSources ?? [];
    const truncated = degradedAll.includes(INBOX_TRUNCATED);
    const degraded = degradedAll.some((source) => source !== INBOX_TRUNCATED);
    const waiting = this.#order.of(open);
    const entries = [...outcomes, ...waiting, ...this.#open(pending, kept)];
    const find = (inboxId: string | undefined) =>
      entries.find(({ item }) => item.inboxId === inboxId) ??
      this.#otherPull(inboxId, waiting, kept);
    this.#turnTo(
      isFromTopic(selected) && !holds(tab, selected) ? "all" : tab,
      selected,
      find(selected)?.item,
      waiting,
    );
    this.#route.tab = this.#tab;
    const lead = waiting.find(({ item }) => isIn(this.#tab, item));
    const chosen = () => selected ?? (opensFirst ? this.#first : undefined);
    const ended = sameScope ? this.#ended(all, chosen()) : undefined;
    if (!find(this.#first) && ended === undefined)
      this.#first = lead?.item.inboxId;
    const ask = kept ? undefined : this.#askShown(selected, opensFirst);
    const picked = chosen();
    const card = find(picked) ?? ended;
    // Its card can go by another ID than the address, and so can its row.
    const shown = ask ?? card?.item.inboxId ?? picked;
    this.#messages?.update(state, this.#tab);
    this.#questionOffer?.update(state, Boolean(this.#topics?.waiting().length));
    this.#showTabs(
      state,
      selected,
      (find(selected) ?? pullOf(selected, waiting))?.item,
    );
    this.#holdHeight(ask);
    this.#renderList(
      {
        waiting,
        outcomes,
        degraded,
        truncated,
        asks: this.#asks || this.#hasTopics(),
        kept,
      },
      rowOf(shown, card, waiting),
    );
    if (this.#tab === "merges") {
      this.#decision?.update(state, undefined);
      this.#task?.update(state, undefined);
      this.#restCard();
    } else if (ask === undefined) {
      this.#decision?.update(state, undefined);
      this.#task?.update(state, undefined);
      this.#renderCard(card, shown, selected !== undefined, kept);
    } else this.#renderQuestion(ask, selected !== undefined);
  }

  /** What the Hub sent, and what this page is sending. The reply to a merge can
   * keep its card open without adding a waiting row. */
  #items(
    state: LiveState,
    sameScope: boolean,
  ): { all: readonly ViewerInboxItem[]; pending: ViewerInboxItem[] } {
    const items = theirItems(state);
    const sending = sameScope && !state.kept ? this.#sending() : undefined;
    if (!sending) return { all: items, pending: [] };
    return placeOf(sending) === "pull"
      ? { all: items, pending: [sending] }
      : { all: [...items, sending], pending: [] };
  }

  /** A pull request that an address names by an item outside the list: one of
   * several about it, one that waits for somebody else, or one whose place
   * another item took. */
  #otherPull(
    inboxId: string | undefined,
    waiting: readonly Entry[],
    kept: boolean,
  ): Entry | undefined {
    if (inboxId === undefined) return undefined;
    const sent = this.#state.view?.inbox.get(inboxId);
    return sent && placeOf(sent) === "pull"
      ? this.#open([sent], kept)[0]
      : nowFor(inboxId, waiting);
  }

  /** Another person, or another grant: what this page kept of before is over. */
  #forget(scopeEpoch: number): void {
    this.#scopeEpoch = scopeEpoch;
    this.#asks = false;
    this.#pressed.clear();
    this.#asked.clear();
    this.#firstAsk = undefined;
  }

  readonly #isSettled = (item: ViewerInboxItem): boolean =>
    this.#asked.settles(item) ||
    itemIsSettled(item, this.#writes, this.#answers);

  /** The card is out of sight, as it was left. A press that waits for the Hub's
   * reply goes on, and nothing else asks the Hub. */
  #restCard(): void {
    if (!this.#settlement?.busy)
      this.#settlement?.update(this.#state, undefined);
  }

  #hasTopics(): boolean {
    const topics = this.#topics;
    return Boolean(
      topics?.waiting().length ||
        topics?.settled().length ||
        this.#tasks?.waiting.length,
    );
  }

  /** The tabs with their counts. The open card stays open under each tab that
   * has it. */
  #showTabs(
    state: LiveState,
    selected: string | undefined,
    named: ViewerInboxItem | undefined,
  ): void {
    this.#tabs.update(
      this.#tab,
      countWaiting(
        waitingItems(state, this.#isSettled),
        state.kept ? 0 : this.#topics?.count,
        state.kept ? 0 : this.#tasks?.count,
      ),
      (one) =>
        !state.kept &&
        (isPartial(state) || isUnread(one, this.#topics, this.#tasks)),
      (one) => {
        if (isFromTopic(selected) && holds(one, selected)) return selected;
        if (!named || !isIn(one, named)) return undefined;
        return one === "merges" ? named.workId : named.inboxId;
      },
    );
  }

  /** The question or task from a topic whose card is open: the one in the
   * address, or the first beside the list. It takes no place of an item that is open. */
  #askShown(
    selected: string | undefined,
    opensFirst: boolean,
  ): string | undefined {
    if (!this.#topics || this.#tab === "merges") return undefined;
    if (selected !== undefined)
      return isFromTopic(selected) ? selected : undefined;
    if (!opensFirst) return undefined;
    if (!this.#item)
      this.#firstAsk ??= firstFromTopic(this.#tab, this.#topics, this.#tasks);
    return this.#firstAsk;
  }

  /** Beside the open card of a question the list never gets shorter, since the
   * end of a page that shrinks moves the card under the finger. */
  #holdHeight(ask: string | undefined): void {
    const { height } = this.root.getBoundingClientRect();
    const isSame = ask !== undefined && this.#cardKey === `question ${ask}`;
    this.root.style.minHeight = isSame && height ? `${height}px` : "";
  }

  #renderQuestion(address: string, chosen: boolean): void {
    const taskId = taskAt(address);
    const panel = taskId ? this.#task : this.#decision;
    if (!panel) return;
    const key = `question ${address}`;
    if (key !== this.#cardKey) {
      this.#cardKey = key;
      this.#touched = false;
      this.#item = undefined;
      this.detail.hidden = false;
      replaceWithFocus(this.detail, this.#top, panel.root);
    }
    paint(this.#top, chosen ? [this.#back] : []);
    this.#question?.update(this.#state, undefined);
    this.#settlement?.update(this.#state, undefined);
    this.#send.update(undefined);
    this.#task?.update(this.#state, taskId);
    this.#decision?.update(this.#state, taskId ? undefined : address);
  }

  /** The rows of the questions from topics under the tab that is shown. */
  #questionRows(shown: string | undefined): Listed["topics"] {
    const topics = this.#topics;
    if (!topics || this.#state.kept) return undefined;
    const tab = this.#tab;
    const waiting = topics.waiting(tab);
    const row = (card: Parameters<typeof questionRow>[0]) =>
      questionRow(card, {
        opened: card.askId === shown,
        now: this.#state.now,
        tab,
      });
    return {
      waiting: waiting.map(row),
      aside: topics.aside(tab).map(row),
      settled: topics.settled(tab).map(row),
      more: tab !== "tasks" && topics.count > waiting.length,
      asideUnknown: tab !== "tasks" && topics.asideUnknown,
      served: topics.served,
      unread: tab !== "tasks" && topics.unread,
    };
  }

  /** Shows the tab of the address, or All where that tab does not hold the
   * item the address names. What stands open beside the list gives way to an
   * item of the new tab, unless the person has begun to settle it. */
  #turnTo(
    wanted: InboxTab,
    selected: string | undefined,
    named: ViewerInboxItem | undefined,
    waiting: readonly Entry[],
  ): void {
    const open = this.#item;
    const item = named ?? (open?.inboxId === selected ? open : undefined);
    const tab = item && !isIn(wanted, item) ? "all" : wanted;
    if (tab === this.#tab) return;
    this.#tab = tab;
    this.#back.href = inboxHref(tab);
    if (selected !== undefined) return;
    if (this.#firstAsk && !holds(tab, this.#firstAsk))
      this.#firstAsk = undefined;
    const waits = (inboxId: string | undefined) =>
      waiting.find((entry) => entry.item.inboxId === inboxId)?.item;
    const begun = this.#touched ? waits(open?.inboxId) : undefined;
    const first = waits(this.#first);
    this.#first =
      begun?.inboxId ?? (first && isIn(tab, first) ? this.#first : undefined);
  }

  /** The items that wait, without those answered from this page. */
  #open(all: readonly ViewerInboxItem[], kept: boolean): Entry[] {
    return all
      .filter((item) => !this.#isSettled(item))
      .map((item) => ({ item, stage: kept ? "Unconfirmed" : stageOf(item) }));
  }

  /** What became of what this page sent: to the Hub the newest first, then the
   * comments. `asked` names the occurrence of each open item. */
  #outcomes(asked: ReadonlyMap<string, string>): Entry[] {
    const comments = this.#writes
      .answers()
      .filter(({ item }) => !asked.has(item.inboxId))
      .map(
        ({ item, outcome }): Entry => ({
          item,
          stage: outcome.state === "sent" ? "Answered" : "Outcome unknown",
        }),
      );
    const toHub = (this.#answers?.all() ?? [])
      .filter(({ item }) => this.#answers?.settled(item))
      .map((sent) => ({ entry: answerEntry(sent), atMs: sent.sentAtMs }));
    return [
      ...[...this.#receipts(asked), ...toHub]
        .sort((a, b) => b.atMs - a.atMs)
        .map(({ entry }) => entry),
      ...comments,
    ];
  }

  /** The open question once the feed has dropped it unanswered. Its card says
   * so rather than give way to another item under the person's hand. */
  #ended(
    listed: readonly ViewerInboxItem[],
    shown: string | undefined,
  ): Entry | undefined {
    const item = this.#item;
    return item &&
      item.inboxId === shown &&
      asksHub(item) &&
      !this.#answers?.settled(item) &&
      !listed.some(({ inboxId }) => inboxId === shown)
      ? { item, stage: "Ended" }
      : undefined;
  }

  /** An open question that the feed left out although it waits: its answer is
   * under way, or the Hub's list is cut short while its hold is in force. */
  #unlisted(item: ViewerInboxItem): boolean {
    const { view } = this.#state;
    if (!view || view.inbox.has(item.inboxId)) return false;
    return (
      this.#answers?.of(item)?.fate.state === "sending" ||
      (view.health.degradedSources.includes(INBOX_TRUNCATED) &&
        stillHeld(item, view.rows.get(item.workId)))
    );
  }

  /** The open item, if the feed dropped it while its press waits for the
   * Hub's reply. Closing its card now would abandon the press. */
  #sending(): ViewerInboxItem | undefined {
    const item = this.#item;
    if (item && asksHub(item)) return this.#unlisted(item) ? item : undefined;
    return item &&
      this.#settlement?.busy &&
      !this.#pressed.has(item.inboxId) &&
      !this.#state.view?.inbox.has(item.inboxId)
      ? item
      : undefined;
  }

  dispose(): void {
    this.#unsubscribe?.();
    this.#send.cancel();
    this.#settlement?.dispose();
    this.#messages?.dispose();
  }

  /** Presses whose item has left the list. An item that came
   * back waits again, so its press settled nothing. Neither did it settle what
   * has taken the item's place under the same ID. */
  #receipts(listed: ReadonlyMap<string, string>): Told[] {
    for (const [inboxId, pressed] of this.#pressed) {
      const now = listed.get(inboxId);
      if (now === undefined) pressed.left = true;
      else if (pressed.left || now !== occurrenceIn(pressed.item))
        this.#pressed.delete(inboxId);
    }
    return [...this.#pressed.values()]
      .filter(({ left }) => left)
      .map(({ item, atMs }) => ({ entry: { item, stage: "Recorded" }, atMs }));
  }

  #originOf({ workId }: ViewerInboxItem): Origin {
    const row = this.#state.view?.rows.get(workId);
    return {
      row,
      host: row && hostText(row, this.#state),
      repoIcons: this.#state.view?.repoIcons,
      now: this.#state.now,
    };
  }

  #renderList(
    listed: Omit<Listed, "tab" | "unasked" | "topics">,
    shown: string | undefined,
  ): void {
    const { view, now, pause } = this.#state;
    const paused = pause ? [pauseCard(pause)] : [];
    const sources = (view?.health.degradedSources ?? []).filter(
      (source) => source !== INBOX_TRUNCATED,
    );
    this.#listCoverage.update(listed.truncated, sources);
    this.#cardCoverage.update(listed.truncated, sources);
    if (!view) {
      paint(this.root, [
        ...paused,
        this.#tabs.root,
        notice("Waiting for Jig."),
      ]);
      return;
    }
    const tab = this.#tab;
    if (tab === "merges") {
      paint(this.root, [...paused, this.#tabs.root, this.merges]);
      return;
    }
    const topics = this.#questionRows(shown);
    const tasks = taskRows(this.#tasks, this.#state, { shown, tab });
    const work = unaskedWork(view, this.#state.authority);
    const unasked = [
      ...(tab === "tasks" ? [] : decisionsLine(work)),
      ...(tab === "decisions" ? [] : behindBaseLine(work)),
    ];
    paint(this.root, [
      ...paused,
      this.#tabs.root,
      ...(this.#messages ? [this.#messages.root] : []),
      ...groupSections({ ...listed, tab, unasked, topics, tasks }, (entry) =>
        entryRow(entry, this.#originOf(entry.item), {
          opened: entry.item.inboxId === shown,
          now,
          tab,
          title: this.#titleOf(entry.item),
        }),
      ),
      ...(this.#messages ? [this.#messages.computer] : []),
    ]);
  }

  #renderCard(
    entry: Entry | undefined,
    shown: string | undefined,
    chosen: boolean,
    kept: boolean,
  ): void {
    const item = entry?.item;
    const standing = this.#standing(entry, kept);
    const left = item ? undefined : this.#leftRow(shown);
    const key = JSON.stringify([
      shown,
      standing,
      item ? drawnFrom(item) : left?.reason,
    ]);
    if (key !== this.#cardKey) {
      const reframed =
        item !== undefined && item.inboxId === this.#item?.inboxId;
      this.#cardKey = key;
      this.#optionId = undefined;
      this.#touched &&= reframed;
      this.detail.hidden = shown === undefined;
      replaceWithFocus(
        this.detail,
        ...(item
          ? this.#card(item, reframed, standing)
          : [this.#top, ...leftCard(left)]),
        this.#cardCoverage.root,
      );
    }
    this.#item = item;
    paint(this.#top, chosen ? [this.#back] : []);
    if (entry) {
      paint(this.#stage, [stageText(entry.stage)]);
      this.#paintOrigin(entry, kept);
      if (standing.over) paint(this.#receipt, this.#told(entry));
    }
    const waits = kept || standing.over ? undefined : item;
    this.#question?.update(this.#state, waits);
    this.#markDraft(waits);
    // An item held for its reply may have lost its row with its place.
    if (!item || item !== this.#sending())
      this.#settlement?.update(this.#state, waits);
    this.#guide();
    this.#offer();
  }

  #markDraft(item: ViewerInboxItem | undefined): void {
    this.#draft.hidden = !(
      item?.category === "needs-decision" &&
      !isIn(this.#tab, item) &&
      (asksHub(item)
        ? this.#question?.hasDraft
        : this.#optionId !== undefined && !this.#writes.answered(item))
    );
  }

  /** What the open card ends with, for the person who looks at it. */
  #standing(entry: Entry | undefined, kept: boolean): Standing {
    const item = entry?.item;
    const forHub = item !== undefined && asksHub(item);
    return {
      kept,
      may: forHub
        ? mayAnswer(this.#state, item.repoId)
        : item !== undefined && this.#mayPress(item),
      over:
        entry?.stage === "Recorded" ||
        entry?.stage === "Ended" ||
        (forHub && (entry?.stage === "Answered" || entry?.stage === "Acted")),
    };
  }

  /** What became of an item that no longer waits here. */
  #told({ item, stage }: Entry): HTMLElement[] {
    const row = this.#state.view?.rows.get(item.workId);
    if (stage === "Ended") return [notice(endedText(item, row))];
    const sent = this.#answers?.of(item);
    if (sent) return answerReceipt(sent, row);
    const pressed = this.#pressed.get(item.inboxId);
    return pressed ? receipt(pressed.press, pressed.atMs, row) : [];
  }

  #paintOrigin({ item, stage }: Entry, kept: boolean): void {
    const origin = this.#originOf(item);
    const about = originOf(item, origin, kept);
    paint(
      this.#origin,
      item.category === "needs-decision" || stage === "Recorded"
        ? about
        : [...about, ...reported(item, origin), evidence(item)],
    );
  }

  /** The card's question and next step, in the words of the Hub's answer once
   * it is here. */
  #guide(): void {
    const item = this.#item;
    if (!item || item.category === "needs-decision") return;
    const may = this.#mayPress(item);
    const press = this.#settlement && pressOf(item);
    const withheld = may
      ? this.#settlement?.withheld(press)
      : this.#mayNotMerge(item)
        ? "stated"
        : undefined;
    const title = withheld ? withheldTitleOf(item, withheld) : titleOf(item);
    paint(this.#ask, [
      h("h2", "", revealProse(title)),
      ...(withheld ? [] : [h("p", "muted inbox-why", whyOf(item))]),
      ...(withheld === "facts"
        ? [
            h(
              "p",
              "muted inbox-why",
              "Jig last read it in full ",
              timestamp(item.createdAtMs),
            ),
          ]
        : []),
    ]);
    const allowed = withheld ? mergeWithheld[withheld] : nextOf(item);
    const said = press && !may ? NO_ACCESS : allowed;
    if (this.#guidance.textContent !== said) this.#guidance.textContent = said;
  }

  #mayPress(item: ViewerInboxItem): boolean {
    const press = pressOf(item);
    return press !== undefined && mayPress(this.#state, press, item.repoId);
  }

  /** A ready pull request whose Merge button can't come for this person. */
  #mayNotMerge(item: ViewerInboxItem): boolean {
    return (
      pressOf(item) === "Merge" &&
      this.#state.authority !== undefined &&
      !mayPress(this.#state, "Merge", item.repoId)
    );
  }

  /** An item's line in the list, asking nothing a person may not do. */
  #titleOf(item: ViewerInboxItem): string {
    return this.#mayNotMerge(item)
      ? withheldTitleOf(item, "stated")
      : titleOf(item);
  }

  /** What settles an action: the press on this card, or where to go. */
  #actionBody(item: ViewerInboxItem, may: boolean): HTMLElement[] {
    const press = this.#settlement && pressOf(item);
    return [
      h("h3", "inbox-next", press ? "What happens next" : "What to do"),
      this.#guidance,
      ...(press && may ? (this.#settlement?.controls(press) ?? []) : []),
    ];
  }

  #cardBody(item: ViewerInboxItem, kept: boolean, may: boolean): HTMLElement[] {
    if (kept) return [notice(UNCONFIRMED_NOTICE)];
    if (item.category !== "needs-decision") return this.#actionBody(item, may);
    const note = h(
      "p",
      "muted inbox-note",
      icon("checked", 16),
      "You answer as yourself. Nothing is sent until you confirm it.",
    );
    if (asksHub(item))
      return [
        ...(this.#question ? [this.#question.root] : []),
        ...(may && item.decision ? [note] : []),
      ];
    const read = answerable(item);
    if ("fault" in read) return [notice(read.fault)];
    return [this.#form(read.decision), this.#send.root, note];
  }

  /** The pull request that a card about its repair rounds named, once the card
   * is gone, as far as this person may see it. */
  #leftRow(inboxId: string | undefined): ViewerRowUpdate | undefined {
    const [, workId = ""] =
      /^round:(pull:[^:]+:[^:]+:\d+):/.exec(inboxId ?? "") ?? [];
    return this.#state.view?.rows.get(workId);
  }

  #card(
    item: ViewerInboxItem,
    reframed: boolean,
    { kept, may, over }: Standing,
  ): HTMLElement[] {
    const top = this.#top;
    const title = titleOf(item);
    const isDecision = item.category === "needs-decision";
    const heading = h("h2", "", revealProse(title));
    const why = whyOf(item);
    const texts = isDecision && !asksHub(item) ? [why, item.summary] : [why];
    return [
      top,
      h(
        "div",
        "inbox-line",
        cardHead(item),
        h("span", "", this.#draft, this.#stage),
      ),
      // Only an agent's own words stand as a quotation.
      isDecision
        ? h(
            "blockquote",
            "inbox-question",
            heading,
            ...texts.flatMap((text) =>
              text && text !== title
                ? [h("p", "muted inbox-why", revealProse(text))]
                : [],
            ),
          )
        : this.#ask,
      ...(reframed && isDecision && !asksHub(item) && !kept
        ? [notice("The question changed. Choose again.")]
        : []),
      this.#origin,
      ...(isDecision ? [evidence(item)] : []),
      ...(over ? [this.#receipt] : this.#cardBody(item, kept, may)),
    ];
  }

  #form(decision: ViewerDecision): HTMLElement {
    const { recommended } = decision.framing.call;
    const choices = orderedOptions(decision).map((option) =>
      optionField(option, option.id === recommended, () => {
        this.#optionId = option.id;
        this.#offer();
      }),
    );
    this.#note = h("input");
    this.#note.type = "text";
    this.#note.maxLength = 500;
    this.#note.addEventListener("input", () => this.#offer());
    this.#noteLabel = h("span", "", NOTE_LABEL);
    const { steps } = decision.framing;
    return h(
      "div",
      "answer-form",
      steps.length > 0 && h("h3", "", "Needed whichever you choose"),
      steps.length > 0 &&
        h("ul", "", ...steps.map((step) => h("li", "", prose(step)))),
      h(
        "fieldset",
        "",
        h("legend", "", "Your answer"),
        ...choices,
        this.#wordsField(),
        h("label", "facet-field", this.#noteLabel, this.#note),
      ),
    );
  }

  /** The choice to answer in one's own words, which the text field then holds. */
  #wordsField(): HTMLElement {
    const input = h("input");
    input.type = "radio";
    input.name = "relay-answer";
    input.value = IN_WORDS;
    input.addEventListener("change", () => {
      this.#optionId = IN_WORDS;
      this.#offer();
    });
    return h(
      "label",
      "answer-option",
      input,
      h(
        "span",
        "",
        h("span", "", h("strong", "", "In your own words")),
        h(
          "small",
          "",
          "The agent reads what you write. It answers this version of the question only.",
        ),
      ),
    );
  }

  /** Why the panel cannot prepare the answer yet. */
  #pickFault(): string | undefined {
    if (!this.#optionId) return "Choose an option to continue.";
    return this.#optionId === IN_WORDS && !this.#note.value.trim()
      ? "Write your answer to continue."
      : undefined;
  }

  /** Any edit, reframing, lock or lost connection reaches the panel as a new key. */
  #offer(): void {
    const item = this.#state.kept ? undefined : this.#item;
    const read = item && !asksHub(item) ? answerable(item) : undefined;
    if (!item || !read || "fault" in read) {
      this.#send.update(undefined);
      return;
    }
    const subject = this.#writes.answerSubject(item);
    const state = this.#writes.outcome(subject)?.state;
    const settled = state !== undefined && state !== "refused";
    const form = this.detail.querySelector("fieldset");
    if (form) form.disabled = settled;
    const { view, scopeEpoch } = this.#state;
    const listed = view?.inbox.has(item.inboxId);
    this.#noteLabel.textContent =
      this.#optionId === IN_WORDS ? WORDS_LABEL : NOTE_LABEL;
    const pick = { optionId: this.#optionId ?? "", note: this.#note.value };
    this.#send.update({
      subject,
      key: JSON.stringify([this.#cardKey, pick, scopeEpoch]),
      repo: answerRepo(read.decision) ?? item.repoId,
      fault: this.#pickFault(),
      action: "Preview answer",
      prepare: (signal) => this.#writes.prepareAnswer(item, pick, signal),
      pending: listed
        ? PENDING
        : `Jig no longer lists this question. ${PENDING}`,
    });
  }
}
