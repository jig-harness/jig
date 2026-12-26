// Scope: the Inbox. Items waiting for a person appear in priority order
// (escalated writes, publications waiting for approval, handed-off rounds and
// follow-ups, merge-ready pull requests, then remaining items), apart from
// structured questions and answers sent from this page.
import type { ViewerDecision, ViewerInboxItem } from "@jig/protocol/contract";
import { h, link, notice, paint, replaceWithFocus, timestamp } from "./dom.ts";
import { icon, type IconName } from "./icons.ts";
import { asksHub, endedText, mayAnswer, stillHeld } from "./hub-question.ts";
import {
  answerReceipt,
  cardHead,
  type Entry,
  entryRow,
  evidence,
  inboxRank,
  optionField,
  type Origin,
  originOf,
  receipt,
  reported,
  stageOf,
  stageText,
} from "./inbox-card.ts";
import {
  InboxSettlement,
  mayPress,
  type Press,
  pressOf,
} from "./inbox-settle.ts";
import { InboxMessages } from "./inbox-messages.ts";
import {
  kindOf,
  mergeWithheld,
  nextOf,
  titleOf,
  whyOf,
  withheldTitleOf,
} from "./inbox-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { answerRepo, type PersonalWrites } from "./personal-write.ts";
import { prose, revealProse } from "./prose.ts";
import { type HubPause, pauseText } from "./pause-words.ts";
import { QuestionPanel } from "./question-panel.ts";
import {
  type RoundCardPresentation,
  type RoundRequestState,
  type RoundWorkRowState,
  roundCardState,
} from "./round-card.ts";
import { relayHref } from "./routes.ts";
import { SendPanel } from "./send-panel.ts";
import { type SentAnswer, SentAnswers } from "./sent-answers.ts";
import { stable } from "./stable.ts";
import { answerable, IN_WORDS, orderedOptions } from "./structured-answer.ts";
import { behindBaseLine, decisionsLine } from "./unasked-lines.ts";
import { unaskedWork } from "./unasked-work.ts";
import { deviceNow } from "./wall-time.ts";
import { hostText } from "./work-detail.ts";

const NOTE_LABEL = "Note (optional, public)";
const WORDS_LABEL = "Your answer (public)";
const PENDING =
  "Waiting for Jig to report what happened next. This shows only that GitHub has the answer.";
const UNCOVERED_QUESTIONS =
  "Not covered yet. Jig has sent no agent’s question to this page. Whoever runs the hub has to turn on agent questions first.";
const PARTIAL_EMPTY = "Unknown while source coverage is partial.";
const INBOX_TRUNCATED = "inbox:truncated";
const TRUNCATED_NOTICE =
  "Showing the first 200 waiting items by priority. Additional lower-priority items are not shown here.";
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

type Group = {
  readonly id: "answers" | "actions" | "outcomes";
  readonly title: string;
  readonly sign: IconName;
  readonly entries: readonly Entry[];
  /** What the group says when it has nothing, if it stands even then. */
  readonly empty?: string;
  /** Whether the Hub reports such items completely, so none means zero. */
  readonly known?: boolean;
};

function byUrgency(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    inboxRank(a) - inboxRank(b) ||
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

function byTime(a: ViewerInboxItem, b: ViewerInboxItem): number {
  return (
    a.createdAtMs - b.createdAtMs ||
    (a.inboxId < b.inboxId ? -1 : a.inboxId > b.inboxId ? 1 : 0)
  );
}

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

function buildGroups(
  questions: readonly Entry[],
  actions: readonly Entry[],
  outcomes: readonly Entry[],
  degraded: boolean,
  truncated: boolean,
  asks: boolean,
  kept: boolean,
): readonly Group[] {
  const answersGroup: Group = {
    id: "answers",
    title: "Needs your answer",
    sign: "question",
    entries: questions,
    known: asks && !degraded && !kept,
    empty: degraded
      ? PARTIAL_EMPTY
      : asks
        ? "No open requests in this view."
        : UNCOVERED_QUESTIONS,
  };
  const actionsGroup: Group = {
    id: "actions",
    title: "Needs your action",
    sign: "warning",
    entries: actions,
    known: !degraded && !truncated && !kept,
    ...(actions.length === 0 && degraded ? { empty: PARTIAL_EMPTY } : {}),
  };
  const outcomesGroup: Group = {
    id: "outcomes",
    title: "Recent outcomes",
    sign: "clock",
    entries: outcomes,
    empty: "What you answer or settle on this page appears here.",
  };
  return actions.length > 0 && questions.length === 0
    ? [actionsGroup, answersGroup, outcomesGroup]
    : [answersGroup, actionsGroup, outcomesGroup];
}

export class InboxView {
  readonly root = h("section", "list-column inbox-list");
  readonly detail = h("aside", "work-detail");
  readonly #writes: PersonalWrites;
  readonly #send: SendPanel;
  readonly #settlement: InboxSettlement | undefined;
  readonly #answers: SentAnswers | undefined;
  readonly #question: QuestionPanel | undefined;
  readonly #messages: InboxMessages | undefined;
  readonly #unsubscribe: (() => void) | undefined;
  readonly #pressed = new Map<string, Pressed>();
  #state: LiveState;
  #route: { selected?: string | undefined; opensFirst: boolean } = {
    opensFirst: false,
  };
  #item: ViewerInboxItem | undefined;
  #over = false;
  /** The item that stands open without a choice, kept while it is here so
   * that an answer's receipt is not replaced by the next item. */
  #first: string | undefined;
  /** The Hub has sent a framed question in the current scope epoch. One that
   * sends none at all does not cover structured questions yet. */
  #asks = false;
  #scopeEpoch = 0;
  readonly #top = h("div", "detail-top");
  readonly #back = link("← Inbox", relayHref("inbox"), "detail-back");
  readonly #stage = h("span", "");
  readonly #origin = h("div", "inbox-origin");
  readonly #receipt = h("div", "inbox-receipt");
  readonly #ask = h("div", "inbox-ask");
  readonly #guidance = h("p", "muted inbox-guidance");
  #optionId: string | undefined;
  #note = h("input");
  #noteLabel = h("span");
  #cardKey = "";

  /** `answers` outlive this page of the Inbox where the caller keeps them. */
  constructor(
    state: LiveState,
    writes: PersonalWrites,
    viewer?: LiveViewer,
    answers = viewer && new SentAnswers(viewer),
  ) {
    this.#state = state;
    this.#scopeEpoch = state.scopeEpoch;
    this.#writes = writes;
    this.#send = new SendPanel(writes);
    this.#answers = answers;
    this.#question = answers && new QuestionPanel(answers);
    this.#messages = viewer && new InboxMessages(viewer);
    this.#unsubscribe = answers?.subscribe(() => {
      const { selected, opensFirst } = this.#route;
      this.update(this.#state, selected, opensFirst);
    });
    this.#settlement =
      viewer &&
      new InboxSettlement(
        viewer,
        (workId, press, said = press, target) => {
          const current = this.#item;
          const listed = target?.inboxId
            ? this.#state.view?.inbox.get(target.inboxId)
            : undefined;
          const item =
            target !== undefined
              ? current?.inboxId === target.inboxId
                ? current
                : listed
              : current;
          if (!item || item.workId !== workId || pressOf(item) !== press)
            return;
          if (target !== undefined && occurrenceIn(item) !== target.occurrence)
            return;
          this.#pressed.set(item.inboxId, {
            item,
            press: said,
            atMs: deviceNow(),
          });
          // The feed may have dropped the item before this reply, and may have
          // nothing more to say. The control finishes its own step first.
          queueMicrotask(() => {
            const { selected, opensFirst } = this.#route;
            if (this.#item === item)
              this.update(this.#state, selected, opensFirst);
          });
        },
        () => this.#guide(),
      );
    this.root.tabIndex = -1;
    this.detail.tabIndex = -1;
    this.detail.setAttribute("aria-label", "Inbox item");
    this.#back.dataset.focus = "close-detail";
  }

  update(
    state: LiveState,
    selected: string | undefined,
    opensFirst = false,
  ): void {
    this.#state = state;
    this.#route = { selected, opensFirst };
    this.#messages?.update(state);
    const sameScope = state.scopeEpoch === this.#scopeEpoch;
    if (!sameScope) {
      this.#scopeEpoch = state.scopeEpoch;
      this.#asks = false;
      this.#pressed.clear();
    }
    this.#settlement?.sync(state);
    const kept = Boolean(state.kept);
    this.#answers?.sync(state);
    const sending = sameScope && !kept ? this.#sending() : undefined;
    const all = [
      ...(state.view?.inbox.values() ?? []),
      ...(sending ? [sending] : []),
    ];
    this.#asks ||= all.some(({ category }) => category === "needs-decision");
    const open = this.#open(all, kept);
    // A question asked again or reworded takes its card back from the old answer.
    const asked = new Map(
      open.map(({ item }) => [item.inboxId, occurrenceIn(item)]),
    );
    const outcomes = this.#outcomes(asked);
    const isDecision = ({ item }: Entry) => item.category === "needs-decision";
    const questions = open
      .filter(isDecision)
      .sort((a, b) => byTime(a.item, b.item));
    const actions = open
      .filter((entry) => !isDecision(entry))
      .sort((a, b) => byUrgency(a.item, b.item));
    const degradedAll = state.view?.health.degradedSources ?? [];
    const truncated = degradedAll.includes(INBOX_TRUNCATED);
    const degraded = degradedAll.some((source) => source !== INBOX_TRUNCATED);
    const actionsFirst = actions.length > 0 && questions.length === 0;
    const entries = actionsFirst
      ? [...actions, ...questions, ...outcomes]
      : [...outcomes, ...questions, ...actions];
    const find = (inboxId: string | undefined) =>
      entries.find(({ item }) => item.inboxId === inboxId);
    const [lead] = actionsFirst ? actions : [...questions, ...actions];
    const chosen = () => selected ?? (opensFirst ? this.#first : undefined);
    const ended = sameScope ? this.#ended(all, chosen()) : undefined;
    if (!find(this.#first) && ended === undefined)
      this.#first = lead?.item.inboxId;
    const shown = chosen();
    this.#renderList(
      buildGroups(
        questions,
        actions,
        outcomes,
        degraded,
        truncated,
        this.#asks,
        kept,
      ),
      shown,
    );
    this.#renderCard(find(shown) ?? ended, shown, selected !== undefined, kept);
  }

  /** The items that wait, without those answered from this page. */
  #open(all: readonly ViewerInboxItem[], kept: boolean): Entry[] {
    return all
      .filter(
        (item) => !this.#writes.answered(item) && !this.#answers?.settled(item),
      )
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
    };
  }

  #renderList(groups: readonly Group[], shown: string | undefined): void {
    const { view, now, pause } = this.#state;
    const paused = pause ? [pauseCard(pause)] : [];
    if (!view) {
      paint(this.root, [...paused, notice("Waiting for Jig.")]);
      return;
    }
    const unasked = unaskedWork(view);
    const degraded = view.health.degradedSources;
    const truncated = degraded.includes(INBOX_TRUNCATED);
    const sources = degraded.filter((source) => source !== INBOX_TRUNCATED);
    const warnings = [
      ...(truncated ? [notice(TRUNCATED_NOTICE)] : []),
      ...(sources.length
        ? [
            notice(
              `Source coverage is partial (${sources.join(", ")}). Items waiting there may be missing.`,
            ),
          ]
        : []),
    ];
    paint(this.root, [
      ...paused,
      ...warnings,
      ...(this.#messages ? [this.#messages.root] : []),
      ...groups
        .filter(({ entries, empty }) => entries.length || empty)
        .map(({ id, title, sign, entries, empty, known = true }) =>
          h(
            "section",
            "",
            h(
              "h2",
              "eyebrow inbox-group",
              icon(sign, 15),
              known ? `${title} · ${entries.length}` : title,
            ),
            entries.length
              ? h(
                  "ul",
                  "inbox-rows",
                  ...entries.map((entry) =>
                    entryRow(entry, this.#originOf(entry.item), {
                      opened: entry.item.inboxId === shown,
                      now,
                      title: this.#titleOf(entry),
                    }),
                  ),
                )
              : h("p", "muted", empty),
            ...(id === "answers" ? decisionsLine(unasked) : []),
            ...(id === "actions" ? behindBaseLine(unasked) : []),
          ),
        ),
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
    const key = JSON.stringify([shown, standing, item && drawnFrom(item)]);
    if (key !== this.#cardKey) {
      const reframed =
        item !== undefined && item.inboxId === this.#item?.inboxId;
      this.#cardKey = key;
      this.#optionId = undefined;
      this.detail.hidden = shown === undefined;
      replaceWithFocus(this.detail, ...this.#card(item, reframed, standing));
    }
    this.#item = item;
    this.#over = standing.over;
    paint(this.#top, chosen ? [this.#back] : []);
    if (entry) {
      paint(this.#stage, [stageText(entry.stage)]);
      this.#paintOrigin(entry, kept);
      if (standing.over) paint(this.#receipt, this.#told(entry));
    }
    const waits = kept || standing.over ? undefined : item;
    this.#question?.update(this.#state, waits);
    // An item held for its reply may have lost its row with its place.
    if (!item || item !== this.#sending())
      this.#settlement?.update(this.#state, waits);
    this.#guide();
    this.#offer();
  }

  /** What the open card ends with, for the person who looks at it. */
  #standing(entry: Entry | undefined, kept: boolean): Standing {
    const item = entry?.item;
    const forHub = item !== undefined && asksHub(item);
    return {
      kept,
      may: forHub
        ? mayAnswer(this.#state)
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

  #roundCard(item: ViewerInboxItem, over = false): RoundCardPresentation {
    const itemOccurrence = occurrenceIn(item);
    const tracked = this.#settlement?.roundRequest(item);
    const pressed = this.#pressed.get(item.inboxId);
    const pressedOccurrence = pressed ? occurrenceIn(pressed.item) : undefined;
    const requestOccurrence =
      tracked?.occurrence ??
      (pressedOccurrence === itemOccurrence ? pressedOccurrence : undefined);
    const requestState: RoundRequestState = tracked
      ? tracked.state
      : pressedOccurrence === itemOccurrence
        ? "recorded"
        : "none";
    const workRow: RoundWorkRowState = this.#settlement
      ? this.#settlement.rowState(this.#state, item)
      : "missing";
    return roundCardState({
      item,
      itemOccurrence,
      requestOccurrence,
      requestState,
      workRow,
      mayOperate: this.#mayPress(item),
      hubPaused: Boolean(this.#state.pause),
      live: this.#state.phase === "live",
      canCheckOutcome: this.#settlement?.canCheckOutcome(this.#state) ?? false,
      kept: Boolean(this.#state.kept),
      over,
    });
  }

  #cardTitle(
    item: ViewerInboxItem,
    withheld: keyof typeof mergeWithheld | undefined,
  ): string {
    if (withheld) return withheldTitleOf(item, withheld);
    if (kindOf(item) === "round")
      return this.#roundCard(item, this.#over).title;
    return titleOf(item);
  }

  #cardGuidance(
    item: ViewerInboxItem,
    press: Press | undefined,
    may: boolean,
    withheld: keyof typeof mergeWithheld | undefined,
  ): string {
    if (kindOf(item) === "round")
      return this.#roundCard(item, this.#over).guidance ?? "";
    if (press && !may) return NO_ACCESS;
    if (withheld) return mergeWithheld[withheld];
    return nextOf(item);
  }

  #syncRowTitle(item: ViewerInboxItem, shownTitle: string): void {
    if (kindOf(item) !== "round") return;
    const rowTitle = [
      ...this.root.querySelectorAll<HTMLElement>(".inbox-row .record-title"),
    ].find((node) => node.dataset.focus === item.inboxId);
    if (rowTitle && rowTitle.textContent !== shownTitle)
      rowTitle.textContent = shownTitle;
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
    const shownTitle = revealProse(this.#cardTitle(item, withheld));
    paint(this.#ask, [
      h("h2", "", shownTitle),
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
    this.#syncRowTitle(item, shownTitle);
    const said = this.#cardGuidance(item, press, may, withheld);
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
  #titleOf({ item, stage }: Entry): string {
    if (this.#mayNotMerge(item)) return withheldTitleOf(item, "stated");
    if (kindOf(item) === "round")
      return this.#roundCard(item, stage === "Recorded" || stage === "Ended")
        .title;
    return titleOf(item);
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

  #card(
    item: ViewerInboxItem | undefined,
    reframed: boolean,
    { kept, may, over }: Standing,
  ): HTMLElement[] {
    const top = this.#top;
    if (!item)
      return [
        top,
        notice(
          "This item is no longer in your Inbox. It was settled, or newer evidence replaced it.",
        ),
      ];
    const title = titleOf(item);
    const isDecision = item.category === "needs-decision";
    const heading = h("h2", "", revealProse(title));
    const why = whyOf(item);
    const texts = isDecision && !asksHub(item) ? [why, item.summary] : [why];
    return [
      top,
      h("div", "inbox-line", cardHead(item), this.#stage),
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
