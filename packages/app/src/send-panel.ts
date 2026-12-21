// Scope: the confirm-then-send control that answers and dispatch share. It
// shows the exact write and its actor first, and any change to what it was
// built from withdraws the confirmation.
import { button, h, link, replaceWithFocus, sourceLink } from "./dom.ts";
import { icon } from "./icons.ts";
import { OneTask } from "./one-task.ts";
import {
  type Outcome,
  type PersonalWrites,
  type PreparedWrite,
  WriteRefusal,
} from "./personal-write.ts";
import { relayHref } from "./routes.ts";

export interface SendOffer {
  readonly subject: string;
  /** Everything the confirmation depends on, beside the account. */
  readonly key: string;
  readonly repo: string | undefined;
  /** Why nothing can be prepared now. */
  readonly fault: string | undefined;
  readonly action: string;
  readonly prepare: (signal: AbortSignal) => Promise<PreparedWrite>;
  /** What acceptance by GitHub does not show. */
  readonly pending: string;
}

/** The option an answer picks, in the words the person chose it by. A restored
 * attempt no longer holds it. */
function picked(write: PreparedWrite) {
  return write.kind === "answer"
    ? write.item.decision?.framing.call.options.find(
        ({ id }) => id === write.pick.optionId,
      )
    : undefined;
}

function requestCount(count: number): string {
  return `${count} GitHub ${count === 1 ? "request" : "requests"}`;
}

export class SendPanel {
  readonly root = h("section", "send-panel");
  readonly #writes: PersonalWrites;
  #offer: SendOffer | undefined;
  #pinned = "";
  #prepared: PreparedWrite | undefined;
  readonly #task = new OneTask(
    () => this.#render(),
    (error) => {
      if (error instanceof WriteRefusal) return error.message;
      throw error;
    },
  );
  #rendered = "";

  constructor(writes: PersonalWrites) {
    this.#writes = writes;
    this.root.setAttribute("aria-live", "polite");
    this.root.tabIndex = -1;
  }

  update(offer: SendOffer | undefined): void {
    const { vault } = this.#writes;
    const account = offer?.repo ? vault.accountFor(offer.repo) : undefined;
    const pinned = JSON.stringify([
      offer?.subject,
      offer?.key,
      offer?.fault,
      account?.revision,
      this.#writes.sessionFault(),
    ]);
    if (pinned !== this.#pinned) this.cancel();
    this.#pinned = pinned;
    this.#offer = offer;
    this.#render();
  }

  /** Withdraws a confirmation and stops a check or a send that has not written. */
  cancel(): void {
    this.#task.stop();
    this.#prepared = undefined;
  }

  #prepare(offer: SendOffer): void {
    this.#task.run(async (signal) => {
      const prepared = await offer.prepare(signal);
      if (!signal.aborted) this.#prepared = prepared;
    });
  }

  #send(prepared: PreparedWrite): void {
    this.#prepared = undefined;
    this.#task.run((signal) => this.#writes.send(prepared, signal));
  }

  #action(
    text: string,
    act: () => void,
    style = "button",
    enabled = true,
  ): HTMLButtonElement {
    const control = button(text, style);
    control.dataset.focus = "send-action";
    control.disabled = !enabled || this.#task.busy;
    control.addEventListener("click", act);
    return control;
  }

  #settled(
    offer: SendOffer,
    outcome: Exclude<Outcome, { state: "refused" }>,
  ): HTMLElement[] {
    if (outcome.state === "sending" || outcome.state === "writing")
      return [h("p", "", "Sending…")];
    const { sender, target, kind } = outcome.attempt;
    const option = picked(outcome.attempt);
    if (outcome.state === "unknown")
      return [
        h("h3", "", "Outcome unknown"),
        h(
          "p",
          "",
          `GitHub's answer did not arrive, so this may or may not be on ${target}.`,
        ),
        this.#action("Check GitHub", () =>
          this.#task.run(() => this.#writes.reconcile(offer.subject)),
        ),
        h(
          "p",
          "muted",
          "Clear this only after checking GitHub yourself. Relay checks again before sending.",
        ),
        this.#action("Clear this attempt", () => {
          this.#writes.discard(offer.subject);
          this.#render();
        }),
      ];
    return [
      ...(kind === "answer" ? [h("h3", "", "Decision receipt")] : []),
      ...(option ? [h("strong", "", `You · ${option.name}`)] : []),
      h(
        "p",
        "good send-step",
        icon("ready", 17),
        kind === "answer"
          ? "Answer sent · Accepted by GitHub"
          : "Accepted by GitHub",
      ),
      h(
        "p",
        "",
        `Sent to ${target} as ${sender.login} · ${requestCount(outcome.requests)}. `,
        outcome.url && sourceLink("Open comment", outcome.url),
      ),
      h("p", "muted", offer.pending),
    ];
  }

  #confirm(prepared: PreparedWrite): HTMLElement[] {
    const { sender, target, warning, write, requests } = prepared;
    const option = picked(prepared);
    return [
      h("h3", "", option ? "Confirm your answer" : "Confirm what is sent"),
      ...(option
        ? [
            h(
              "div",
              "answer-picked",
              h("strong", "", option.name),
              h("p", "", option.summary),
            ),
          ]
        : []),
      h("p", "", `To ${target} as ${sender.login}.`),
      ...(warning ? [h("p", "notice", warning)] : []),
      h("pre", "command-text", write),
      h("p", "muted", `Checked with ${requestCount(requests)}.`),
      h(
        "div",
        "detail-actions",
        this.#action(option ? "Edit answer" : "Cancel", () => {
          this.cancel();
          this.#render();
        }),
        this.#action(
          `Send as ${sender.login}`,
          () => this.#send(prepared),
          "button primary",
        ),
      ),
    ];
  }

  #access(repo: string): HTMLElement | undefined {
    const { vault } = this.#writes;
    if (vault.accountFor(repo)) return undefined;
    const { status, problem } = vault.state;
    if (status === "locked")
      return h(
        "div",
        "detail-actions",
        this.#action("Unlock to send", () => void vault.unlock()),
        problem && h("p", "muted", problem),
      );
    return h(
      "p",
      "muted",
      `No token here answers for ${repo.split("/")[0]}. `,
      link("Set up your account", relayHref("account"), "inline-link"),
    );
  }

  #idle(offer: SendOffer): HTMLElement[] {
    const fault = this.#writes.sessionFault() ?? offer.fault;
    const access = offer.repo ? this.#access(offer.repo) : undefined;
    return [
      ...(fault ? [h("p", "muted", fault)] : access ? [access] : []),
      this.#action(
        this.#task.busy ? "Checking…" : offer.action,
        () => this.#prepare(offer),
        "button primary",
        !fault && !access,
      ),
    ];
  }

  #render(): void {
    const offer = this.#offer;
    this.root.hidden = !offer;
    if (!offer) {
      this.root.replaceChildren();
      this.#rendered = "";
      return;
    }
    const last = this.#writes.outcome(offer.subject);
    const outcome = last?.state === "refused" ? undefined : last;
    const message =
      this.#task.message ??
      (last?.state === "refused" ? last.reason : undefined);
    const { status, problem, busy } = this.#writes.vault.state;
    const rendered = JSON.stringify([
      this.#pinned,
      offer.pending,
      outcome?.state,
      this.#prepared?.write,
      message,
      this.#task.busy,
      [status, problem, busy],
    ]);
    if (rendered === this.#rendered) return;
    this.#rendered = rendered;
    const idle = !outcome && !this.#prepared;
    const content = outcome
      ? this.#settled(offer, outcome)
      : this.#prepared
        ? this.#confirm(this.#prepared)
        : this.#idle(offer);
    // styles.css shows an answer's options only while they can still be chosen.
    this.root.toggleAttribute("data-chosen", !idle);
    if (message) content.unshift(h("p", "form-error", message));
    replaceWithFocus(this.root, ...content);
  }
}
