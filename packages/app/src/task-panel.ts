// Scope: the card of a task that an agent hands to a person, and its line in
// the Inbox. A step is text and an address, and nothing here runs one. The card
// is built once for each version that the person reads. What happens to the
// task changes the status line and which button stands in the place of *Done*, so
// nothing moves under a finger.
import type { TaskCard } from "@jig/protocol/task-calls";
import { allow } from "./decision-panel.ts";
import { listed, topicOf, topicRow } from "./decision-parts.ts";
import { isPhone } from "./device.ts";
import { button, h, setText } from "./dom.ts";
import type { LiveState } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import type { InboxTab } from "./routes.ts";
import { taskNote, taskStage, taskStatus } from "./task-words.ts";
import { isTopicQuestion, type TopicQuestions } from "./topic-questions.ts";
import { stepText } from "./topic-text.ts";
import {
  canEnd,
  canTell,
  isBehind,
  isReworded,
  taskAddress,
  taskAt,
  type TaskDraft,
  type TopicTasks,
} from "./topic-tasks.ts";

const MAX_WORDS = 4_000;
/** So long *Done* is off after the person asked for what stands now: the second
 * press of a double click is not their word for it. */
const UNREAD_MS = 1_000;
const DEVICES: Readonly<Record<TaskCard["device"], string | undefined>> = {
  phone: "a phone is enough",
  computer: "needs a computer",
  unstated: undefined,
};

const titleOf = ({ words }: Pick<TaskCard, "words">): string =>
  words ? revealProse(words.title) : "Words not shown any more";
/** As people say it aloud: T for a task. */
const nameOf = ({ number }: TaskCard) => `T${number}`;

export const taskRow = (
  card: TaskCard,
  shown: {
    readonly opened: boolean;
    readonly now: number;
    readonly tab: InboxTab;
  },
): HTMLElement =>
  topicRow(
    {
      name: nameOf(card),
      title: titleOf(card),
      topic: topicOf(card),
      stage: taskStage(card),
      askedAtMs: card.askedAtMs,
      at: taskAddress(card.askId),
    },
    shown,
  );

const questionTab = (tab: InboxTab) => tab === "all" || tab === "decisions";
const taskTab = (tab: InboxTab) => tab === "all" || tab === "tasks";

/** Whether a tab holds what an address names of a topic. */
export const holds = (tab: InboxTab, id: string | undefined): boolean =>
  taskAt(id) ? taskTab(tab) : questionTab(tab);
export const isFromTopic = (id: string | undefined): id is string =>
  isTopicQuestion(id) || taskAt(id) !== undefined;

/** Whether what a tab holds of the topics may be old or not all. */
export const isUnread = (
  tab: InboxTab,
  questions: Pick<TopicQuestions, "unread"> | undefined,
  tasks: Pick<TopicTasks, "unread"> | undefined,
): boolean =>
  (questionTab(tab) && questions?.unread === true) ||
  (taskTab(tab) && tasks?.unread === true);

/** What of the topics stands first under a tab. */
export function firstFromTopic(
  tab: InboxTab,
  questions: TopicQuestions,
  tasks: TopicTasks | undefined,
): string | undefined {
  const question = questionTab(tab) ? questions.waiting(tab)[0] : undefined;
  if (question) return question.askId;
  const task = taskTab(tab) ? tasks?.waiting[0] : undefined;
  return task && taskAddress(task.askId);
}

/** The rows of a tab. On a phone, what needs a computer comes last. */
export function taskRows(
  tasks: TopicTasks | undefined,
  { now, kept }: Pick<LiveState, "now" | "kept">,
  {
    shown,
    tab,
  }: { readonly shown: string | undefined; readonly tab: InboxTab },
) {
  if (!tasks || kept || !taskTab(tab)) return undefined;
  const row = (card: TaskCard) =>
    taskRow(card, { now, tab, opened: taskAddress(card.askId) === shown });
  const phone = isPhone();
  const isLast = ({ device }: TaskCard) => device === "computer" && phone;
  return {
    waiting: tasks.waiting.filter((card) => !isLast(card)).map(row),
    computer: tasks.waiting.filter(isLast).map(row),
    settled: tasks.settled.map(row),
    unread: tasks.unread,
  };
}

const some = (text: string | undefined) => (text ? [text] : undefined);

/** What the agent said of the task, and in one line what it left out. */
function about(
  { stopped, device, blocks }: TaskCard,
  { place, minutes, check, holdsUp }: NonNullable<TaskCard["words"]>,
): HTMLElement[] {
  const time =
    minutes === undefined
      ? undefined
      : `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  // The card lists above what stands still, where anybody named it.
  const isNamed = holdsUp !== undefined || blocks.length > 0;
  const unnamed = stopped ? "The agent did not name it." : undefined;
  const rows: [string, string, (HTMLElement | string)[] | undefined][] = [
    ["Where", "where", place ? stepText(place) : undefined],
    ["Time", "how long", some(time)],
    ["Device", "on which device", some(DEVICES[device])],
    [
      "It worked when",
      "how you see that it worked",
      check ? stepText(check) : undefined,
    ],
    ["Stands still until then", "what stands still", some(unnamed)],
  ];
  const asked = isNamed ? rows.slice(0, -1) : rows;
  const stated = asked.flatMap(([name, , text]) =>
    text ? [h("dt", "", name), h("dd", "", ...text)] : [],
  );
  const left = asked.flatMap(([, missing, text]) => (text ? [] : [missing]));
  return [
    ...(stated.length ? [h("dl", "task-about", ...stated)] : []),
    ...(left.length
      ? [h("p", "muted", `Not stated: ${left.join(", ")}.`)]
      : []),
  ];
}

export class TaskPanel {
  readonly root = h("div", "decision-card question-panel task-card");
  readonly #tasks: TopicTasks;
  readonly #status = h("p", "decision-status");
  readonly #note = h("p", "muted decision-note");
  #ticks: HTMLInputElement[] = [];
  #done = button("");
  /** Stands in the place of *Done* while the card shows less than what is. */
  #look = button("");
  #words = h("textarea");
  #sendWords = button("");
  #askId: string | undefined;
  #built = "";
  #draft: TaskDraft | undefined;
  /** The tasks of which nobody can have read yet what came to stand there, each
   * with the timer that ends its second. */
  readonly #unread = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(tasks: TopicTasks) {
    this.#tasks = tasks;
    this.#status.setAttribute("role", "status");
  }

  update(state: LiveState, askId: string | undefined): void {
    this.#askId = askId;
    const draft = this.#tasks.open(askId);
    if (!draft) {
      this.#built = "";
      return;
    }
    const { read, latest } = draft;
    // Words that the Hub no longer gives leave the page too.
    const words = latest?.words ? (read?.words ?? null) : null;
    const built = JSON.stringify([
      askId,
      draft.absent,
      read?.revision,
      read?.digest,
      read?.done?.reopened,
      words !== null,
    ]);
    if (built !== this.#built) {
      this.#built = built;
      const card = draft.absent || !read ? undefined : { ...read, words };
      this.root.replaceChildren(
        ...(card
          ? this.#parts(card)
          : [h("span", "eyebrow", "Task"), this.#status]),
      );
    }
    this.#paint(draft, state.now);
  }

  #parts(card: TaskCard): HTMLElement[] {
    const { words, askId, done, blocks } = card;
    const heading = h("h2", "", titleOf(card));
    heading.tabIndex = -1;
    const top = h(
      "div",
      "inbox-line",
      h("span", "eyebrow", `${nameOf(card)} / ${topicOf(card)}`),
    );
    if (!words) return [top, heading, this.#status];
    return [
      top,
      heading,
      this.#status,
      ...(done?.reopened
        ? listed("Why the agent opened it again", [
            done.reopened.reason ?? "Words not shown any more",
          ])
        : []),
      ...listed("Stands still until then", [
        ...(words.holdsUp ?? []),
        ...(blocks.length
          ? [`Waiting in this topic: ${blocks.join(", ")}`]
          : []),
      ]),
      this.#steps(askId, words.steps),
      ...about(card, words),
      this.#note,
      ...this.#press(),
      this.#ownWords(askId),
    ];
  }

  #steps(askId: string, steps: readonly string[]): HTMLElement {
    this.#ticks = [];
    const lines = steps.map((step, index) => {
      const tick = h("input");
      tick.type = "checkbox";
      tick.dataset.focus = `step ${index}`;
      tick.addEventListener("change", () =>
        this.#tasks.tick(askId, index, tick.checked),
      );
      this.#ticks.push(tick);
      return h(
        "li",
        "",
        h("label", "", tick, h("span", "", ...stepText(step))),
      );
    });
    return h(
      "div",
      "task-steps",
      h("h3", "", "Steps"),
      h("p", "muted", "Your ticks stay on this device. Nobody else sees them."),
      h("ol", "", ...lines),
    );
  }

  #control(text: string, focus: string, act: (askId: string) => void) {
    const control = button(text);
    control.dataset.focus = focus;
    control.addEventListener("click", () => {
      if (this.#askId && !control.hasAttribute("aria-disabled"))
        act(this.#askId);
    });
    return control;
  }

  #press(): HTMLElement[] {
    this.#done = this.#control(
      "Done",
      "task-done",
      (askId) => void this.#tasks.done(askId),
    );
    this.#look = this.#control("", "look-now", (askId) => {
      clearTimeout(this.#unread.get(askId));
      const ends = setTimeout(() => {
        this.#unread.delete(askId);
        this.#allowDone();
      }, UNREAD_MS);
      this.#unread.set(askId, ends);
      this.#tasks.showNow(askId);
      this.root.querySelector<HTMLElement>("h2")?.focus();
    });
    for (const one of [this.#done, this.#look])
      one.classList.add("primary", "decision-send");
    return [this.#done, this.#look];
  }

  #ownWords(askId: string): HTMLElement {
    this.#words = h("textarea");
    this.#words.rows = 3;
    this.#words.maxLength = MAX_WORDS;
    this.#words.dataset.focus = "task-words";
    this.#words.addEventListener("input", () =>
      this.#tasks.write(askId, this.#words.value),
    );
    this.#sendWords = this.#control(
      "Send your words",
      "send-task-words",
      (id) => void this.#tasks.tell(id),
    );
    const summary = h("summary", "", "Write to the agent");
    summary.dataset.focus = "task-words-fold";
    return h(
      "details",
      "detail-fold decision-words",
      summary,
      h(
        "label",
        "facet-field",
        "For example, why it is not done. It closes nothing. Never paste a secret here: put it where the step says.",
        this.#words,
      ),
      this.#sendWords,
    );
  }

  #paint(draft: TaskDraft, now: number): void {
    setText(this.#status, taskStatus(draft, now));
    const { latest, ticks } = draft;
    if (!latest) return;
    setText(this.#note, taskNote(draft, now));
    for (const [index, tick] of this.#ticks.entries())
      tick.checked = ticks.has(index);
    setText(
      this.#done,
      latest.state === "done"
        ? latest.done?.you
          ? "Done, on your word"
          : "Done"
        : "Done",
    );
    this.#draft = draft;
    this.#allowDone();
    setText(
      this.#look,
      isReworded(draft)
        ? `Read version ${latest.revision}`
        : "Read why it is open again",
    );
    this.#swap(isBehind(draft));
    if (this.#words.value !== draft.words) this.#words.value = draft.words;
    allow(this.#sendWords, canTell(draft) && draft.words.trim() !== "");
  }

  #allowDone(): void {
    const isRead = !this.#unread.has(this.#askId ?? "");
    allow(this.#done, isRead && !!this.#draft && canEnd(this.#draft));
  }

  /** Only one of the two buttons stands there, and the focus goes with it. */
  #swap(isLook: boolean): void {
    const [stands, goes] = isLook
      ? [this.#look, this.#done]
      : [this.#done, this.#look];
    const isFocused = goes === document.activeElement;
    stands.hidden = false;
    goes.hidden = true;
    if (isFocused) stands.focus();
  }
}
