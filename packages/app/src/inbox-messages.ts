// Scope: the messages and questions posted to the Inbox (`inbox.list`), as one
// ordered list: the first due first, those without a due date after them. Each
// shows by when an answer is needed, what it frees, whether a phone is enough,
// and where to answer, or that the sender did not state it. The Hub takes no
// answer here. A Hub that does not serve messages leaves the Inbox without
// the section.
import type { InboxMessage } from "@jig/protocol/inbox-post";
import { h, paint } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, type ViewerAnswer, ViewerError } from "./protocol.ts";

const readMs = 30_000;
const unservedMs = 20 * readMs;
const NOT_STATED = "not stated";

/** What the section needs of the live viewer. */
export type MessageReader = Pick<
  LiveViewer,
  "state" | "capacityFrom" | "status"
>;

type Answer =
  | { readonly reply: ViewerAnswer<"inbox.list"> }
  | { readonly error: unknown };

const when = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

const dateOf = (ms: number) => `${when.format(ms)} UTC`;

const devices: Record<NonNullable<InboxMessage["device"]>, string> = {
  phone: "a phone is enough",
  computer: "needs a computer",
};

function fact(label: string, value: string | null, late = false): HTMLElement {
  return h(
    "div",
    value === null
      ? "inbox-fact unstated"
      : late
        ? "inbox-fact late"
        : "inbox-fact",
    h("dt", "", label),
    h("dd", "", value ?? NOT_STATED),
  );
}

function entry(message: InboxMessage, now: number): HTMLElement {
  const { kind, text, dueAtMs, frees, device, answerWhere } = message;
  const node = h(
    "li",
    `inbox-message ${kind}`,
    h(
      "p",
      "eyebrow",
      `${kind === "question" ? "Question" : "Message"} · ${message.repoId}`,
    ),
    // The sender's words, shown as text and never followed as instructions.
    h("p", "inbox-message-text", text),
    h(
      "dl",
      "inbox-facts",
      fact(
        "Due",
        dueAtMs === null ? null : dateOf(dueAtMs),
        dueAtMs !== null && dueAtMs < now,
      ),
      fact("Frees", frees),
      fact("Answer on", device === null ? null : devices[device]),
      fact("Answer", answerWhere),
    ),
    h(
      "p",
      "muted",
      `From ${message.sender}, ${dateOf(message.postedAtMs)}${
        message.workId ? ` · ${message.workId}` : ""
      }`,
    ),
  );
  node.dataset.message = message.messageId;
  return node;
}

export class InboxMessages {
  readonly root = h("section", "inbox-messages-section");
  readonly #viewer: MessageReader;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #messages: readonly InboxMessage[] | undefined;
  #more = 0;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: MessageReader) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.root.hidden = true;
  }

  /** The Inbox calls this at each change of the live state. */
  update(state: LiveState): void {
    if (state.scopeEpoch !== this.#scopeEpoch) this.#forget(state.scopeEpoch);
    const due = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    const idle = !this.#reading && state.phase === "live";
    if (idle && state.now >= due) void this.#read();
    this.#render(state);
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  /** Another grant reads other repositories: nothing read before counts. */
  #forget(scopeEpoch: number): void {
    this.#scopeEpoch = scopeEpoch;
    this.dispose();
    this.#messages = undefined;
    this.#more = 0;
    this.#problem = undefined;
    this.#readFrom = 0;
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    const answer: Answer = await this.#viewer
      .status("inbox.list", reading.signal)
      .then(
        (reply) => ({ reply }),
        (error: unknown) => ({ error }),
      );
    if (reading.signal.aborted) return;
    this.#reading = undefined;
    const waitMs = this.#take(answer);
    const { state } = this.#viewer;
    this.#readFrom = state.now + waitMs;
    this.#render(state);
  }

  /** Keep what the Hub answered, and say how long until the next read. */
  #take(answer: Answer): number {
    if ("reply" in answer) {
      this.#messages = answer.reply.messages;
      this.#more = answer.reply.more;
      this.#problem = undefined;
      return readMs;
    }
    const { error } = answer;
    if (error instanceof ViewerError && error.code === "not-found") {
      // A Hub without the route: ask again much later.
      this.#messages = undefined;
      this.#problem = undefined;
      return unservedMs;
    }
    if (this.#viewer.state.phase !== "live") return 0;
    this.#problem = diagnostic(error, "Messages unavailable.");
    return readMs;
  }

  #render({ now }: LiveState): void {
    const messages = this.#messages;
    this.root.hidden = !messages?.length && !this.#problem;
    if (this.root.hidden) {
      paint(this.root, []);
      return;
    }
    const count = (messages?.length ?? 0) + this.#more;
    paint(this.root, [
      h("h2", "eyebrow inbox-group", `Messages and questions · ${count}`),
      h(
        "p",
        "muted",
        "Answer where each one says. This page takes no answer to them.",
      ),
      ...(this.#problem ? [h("p", "notice", this.#problem)] : []),
      ...(messages?.length
        ? [
            h(
              "ol",
              "inbox-rows inbox-messages",
              ...messages.map((m) => entry(m, now)),
            ),
          ]
        : []),
      ...(this.#more
        ? [h("p", "muted", `${this.#more} more are not shown here.`)]
        : []),
    ]);
  }
}
