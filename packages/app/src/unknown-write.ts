// Scope: the card of a write whose outcome nobody saw. The Hub looks at the
// destination each time this card opens, and settles by itself what is plain.
// Otherwise a person reads what was sent and what is there now, and answers. An
// answer counts only for the evidence it was given on.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import type { WriteAnswer, WriteCheck } from "@jig/protocol/write-check";
import { button, h, sourceLink, timestamp } from "./dom.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import { diagnostic, ViewerError, ViewerRefusal } from "./protocol.ts";

const SAID: Readonly<Record<WriteAnswer, string>> = {
  arrived: "It arrived",
  "did-not-arrive": "It did not arrive",
};

/** The sent lines of a write that has a text of its own. A Hub that does not
 * know the text says the same. */
const HAS_TEXT = /^A (?:reply to a review thread|draft pull request) /;

/** How long an item stays open before the Hub is asked to look: the keyboard
 * passes many on its way to one. */
const STEADY_MS = 150;

const ELSEWHERE =
  "Jig cannot look at this destination itself, so it cannot take an answer here. Whoever runs Jig can settle it with resolve-effect.";

function problem(error: unknown): string {
  const code = error instanceof ViewerError ? error.code : undefined;
  if (code === "stale-revision")
    return "Nothing was recorded: the destination shows something else now, or this was settled meanwhile. Jig has looked again.";
  if (code === "dependency-unavailable")
    return "Nothing was recorded: GitHub did not answer. Look again in a moment.";
  if (code === "effect-forbidden")
    return "Nothing was recorded: this answer is not possible now.";
  if (code === "not-found")
    return "Jig does not take an answer to this write from you.";
  return diagnostic(error, "Jig could not confirm your answer.");
}

export class UnknownWrite {
  readonly root = h("section", "publication-review unknown-write");
  readonly #viewer: LiveViewer;
  readonly #recorded: (workId: string, said: string) => void;
  #key = "";
  #session: AbortController | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #item: ViewerInboxItem | undefined;
  #check: WriteCheck | undefined;
  #chosen: WriteAnswer | undefined;
  #looking = false;
  #sending = false;
  #message: string | undefined;

  /** `recorded` hears of each answer the Hub has recorded. */
  constructor(
    viewer: LiveViewer,
    recorded: (workId: string, said: string) => void,
  ) {
    this.#viewer = viewer;
    this.#recorded = recorded;
  }

  get busy(): boolean {
    return this.#sending;
  }

  update(state: LiveState, item: ViewerInboxItem | undefined): void {
    const { authority } = state;
    const available =
      item &&
      state.phase === "live" &&
      !state.kept &&
      authority?.principalKind === "human" &&
      authority.capabilities.includes("work.operate") &&
      authority.capabilities.includes("work.read");
    const key = available
      ? JSON.stringify([state.scopeEpoch, item.inboxId, item.createdAtMs])
      : "";
    if (key === this.#key) return;
    this.dispose();
    this.#key = key;
    if (!available) return;
    this.#item = item;
    this.#session = new AbortController();
    const { signal } = this.#session;
    this.#looking = true;
    this.#render();
    this.#timer = setTimeout(() => void this.#look(signal), STEADY_MS);
  }

  dispose(): void {
    this.#session?.abort();
    this.#session = undefined;
    clearTimeout(this.#timer);
    this.#key = "";
    this.#item = undefined;
    this.#check = undefined;
    this.#chosen = undefined;
    this.#looking = false;
    this.#sending = false;
    this.#message = undefined;
    this.root.replaceChildren();
  }

  async #look(signal: AbortSignal): Promise<void> {
    const item = this.#item;
    if (!item || signal.aborted) return;
    this.#looking = true;
    this.#chosen = undefined;
    this.#render();
    try {
      const check = await this.#viewer.change(
        "write.check",
        { inboxId: item.inboxId },
        signal,
      );
      if (signal.aborted) return;
      this.#check = check;
    } catch (error) {
      if (signal.aborted) return;
      this.#check = undefined;
      // An answer's own message says more than that the next look failed.
      this.#message ??=
        error instanceof ViewerError && error.code === "not-found"
          ? "Jig takes no answer to this write here. Whoever runs Jig can settle it with resolve-effect."
          : diagnostic(error, "Jig could not look at the destination.");
    } finally {
      if (!signal.aborted) {
        this.#looking = false;
        this.#render();
      }
    }
  }

  async #send(answer: WriteAnswer, signal: AbortSignal): Promise<void> {
    const item = this.#item;
    const evidence = this.#check?.evidence;
    if (!item || !evidence || this.#sending || signal.aborted) return;
    this.#sending = true;
    this.#message = undefined;
    this.#render();
    try {
      await this.#viewer.change(
        "write.settle",
        { inboxId: item.inboxId, evidence, answer },
        signal,
      );
      if (signal.aborted) return;
      this.#sending = false;
      this.#check = undefined;
      this.#message = `Recorded: ${SAID[answer]}.`;
      this.#render();
      this.#recorded(item.workId, SAID[answer]);
    } catch (error) {
      if (signal.aborted) return;
      this.#sending = false;
      this.#message =
        error instanceof ViewerRefusal
          ? problem(error)
          : `${problem(error)} It may have been recorded; Jig has looked again.`;
      await this.#look(signal);
    }
  }

  /** The text that was sent, as the characters it is, or that it is unknown. */
  #text({ sent, text }: WriteCheck): HTMLElement[] {
    if (!text)
      return HAS_TEXT.test(sent[0] ?? "")
        ? [h("p", "muted", "Jig does not know the text that was sent.")]
        : [];
    const said = text.text ? revealProse(text.text) : "(no text)";
    const quote = h("blockquote", "unknown-write-text", said);
    // A long text scrolls, also from the keyboard.
    quote.tabIndex = 0;
    return [
      ...(text.title === null
        ? []
        : [h("p", "unknown-write-title", revealProse(text.title))]),
      quote,
      ...(text.cut
        ? [h("p", "muted", "This is only the beginning of the text.")]
        : []),
    ];
  }

  #evidence(check: WriteCheck): HTMLElement[] {
    const { sent, sentAtMs, shown } = check;
    const list = (lines: readonly string[]) =>
      lines.map((line) => h("p", "", revealProse(line)));
    return [
      h(
        "div",
        "",
        h("h3", "", "What was sent"),
        ...list(sent),
        ...this.#text(check),
        sentAtMs === null
          ? h("p", "muted", "Jig never let the machine begin it.")
          : h("p", "muted", "Handed over ", timestamp(sentAtMs)),
      ),
      shown &&
        h(
          "div",
          "",
          h("h3", "", "What GitHub shows now"),
          ...list(shown.lines),
          shown.url && h("p", "", sourceLink("Open it on GitHub", shown.url)),
        ),
    ].filter((part): part is HTMLDivElement => !!part);
  }

  #answers(check: WriteCheck, signal: AbortSignal): HTMLElement[] {
    const { answers, absentFromMs, machineRevoked } = check;
    if (this.#chosen === "did-not-arrive")
      return this.#confirmation(machineRevoked, signal);
    const arrived = button(SAID.arrived, "button primary");
    arrived.disabled = this.#sending || !answers.includes("arrived");
    arrived.dataset.focus = "write-arrived";
    arrived.addEventListener("click", () => void this.#send("arrived", signal));
    const absent = button(SAID["did-not-arrive"], "button");
    absent.disabled = this.#sending || !answers.includes("did-not-arrive");
    absent.dataset.focus = "write-absent";
    absent.addEventListener("click", () => {
      this.#chosen = "did-not-arrive";
      this.#render();
      this.root.querySelector<HTMLElement>("[data-focus=write-sure]")?.focus();
    });
    return [
      h("div", "unknown-write-answers", arrived, absent),
      ...(answers.includes("arrived")
        ? []
        : [
            h(
              "p",
              "muted",
              "“It arrived” is not possible while GitHub does not show it.",
            ),
          ]),
      ...(absentFromMs === null
        ? []
        : [
            h(
              "p",
              "muted",
              "The write may still be on its way. “It did not arrive” is possible from ",
              timestamp(absentFromMs),
              ".",
            ),
          ]),
    ];
  }

  /** The write may be made again after this, so it takes a second press. */
  #confirmation(machineRevoked: boolean, signal: AbortSignal): HTMLElement[] {
    const sure = button("Yes, it did not arrive", "button primary");
    sure.disabled = this.#sending;
    sure.dataset.focus = "write-sure";
    sure.addEventListener(
      "click",
      () => void this.#send("did-not-arrive", signal),
    );
    const back = button("Back", "button subtle");
    back.disabled = this.#sending;
    back.addEventListener("click", () => {
      this.#chosen = undefined;
      this.#render();
      this.root
        .querySelector<HTMLElement>("[data-focus=write-absent]")
        ?.focus();
    });
    return [
      h(
        "p",
        "",
        machineRevoked
          ? "The machine that sent it was revoked, so Jig cannot tell whether it stopped. Make sure that it is off or that nothing on it still sends this write."
          : "You confirm that you looked, and that nothing still sends this write.",
      ),
      h("div", "unknown-write-answers", sure, back),
    ];
  }

  /** What the last look found, and what can be answered on it. */
  #found(check: WriteCheck, signal: AbortSignal): HTMLElement[] {
    if (check.state === "settled")
      return [
        h(
          "p",
          "good send-step",
          icon("ready", 17),
          "This write is settled. It leaves your Inbox by itself.",
        ),
      ];
    if (check.evidence)
      return [...this.#evidence(check), ...this.#answers(check, signal)];
    const unread = check.sent.length
      ? "Jig could not read GitHub now, so it cannot take an answer yet."
      : ELSEWHERE;
    return [...this.#evidence(check), h("p", "", unread)];
  }

  #status(): HTMLElement {
    const doing = this.#looking ? "Looking at the destination…" : undefined;
    const said = this.#sending ? "Recording your answer…" : doing;
    const status = h(
      "p",
      "muted",
      [this.#message, said].filter(Boolean).join(" "),
    );
    status.setAttribute("role", "status");
    return status;
  }

  /** Another look, unless one runs or no look can tell anything more. */
  #again(signal: AbortSignal): HTMLElement[] {
    const { state, sent } = this.#check ?? {};
    if (
      this.#looking ||
      this.#sending ||
      state === "settled" ||
      sent?.length === 0
    )
      return [];
    const again = button("Look again", "button subtle");
    again.dataset.focus = "write-again";
    again.addEventListener("click", () => {
      this.#message = undefined;
      void this.#look(signal);
    });
    return [again];
  }

  #render(): void {
    const { signal } = this.#session ?? {};
    const check = this.#check;
    this.root.replaceChildren(
      ...(signal && check ? this.#found(check, signal) : []),
      this.#status(),
      ...(signal ? this.#again(signal) : []),
    );
  }
}
