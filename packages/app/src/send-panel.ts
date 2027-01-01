// Scope: the confirm-then-send control that answers and dispatch share. It
// shows the exact write and its actor first, and any change to what it was
// built from withdraws the confirmation.
import { button, h, link, replaceWithFocus, sourceLink } from "./dom.ts";
import { highlighted } from "./highlight.ts";
import { icon } from "./icons.ts";
import { OneTask } from "./one-task.ts";
import {
  type Outcome,
  type PersonalWrites,
  type PreparedWrite,
  WriteRefusal,
} from "./personal-write.ts";
import { proseLine } from "./prose.ts";
import { relayHref } from "./routes.ts";
import { IN_WORDS } from "./structured-answer.ts";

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
  /** Never render a disabled primary button when blocked or lacking access. */
  readonly hideWhenBlocked?: boolean;
  /** Whether a browser GitHub token is required before starting (default true). */
  readonly needsToken?: boolean;
  /** Whether a saved outcome can still be acted on. */
  readonly recoveryAllowed?: boolean;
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

/** What the person answered by: an option's name, or their own words, whose
 * line the preview shows. */
function answerLabel(write: PreparedWrite): string | undefined {
  if (write.kind === "answer" && write.pick.optionId === IN_WORDS)
    return "in your own words";
  return picked(write)?.name;
}

/** What Jig could not rule out when it dispatched. */
const unreadNote = (write: PreparedWrite): HTMLElement[] =>
  write.kind === "dispatch" && write.unreadPulls
    ? [h("p", "", write.unreadPulls)]
    : [];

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
      offer?.recoveryAllowed,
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

  #unlabelled(
    offer: SendOffer,
    outcome: Extract<Outcome, { state: "unlabelled" }>,
  ): HTMLElement[] {
    const { attempt, reason, labelUncertain } = outcome;
    const label =
      attempt.kind === "dispatch" ? attempt.place.pickup?.label : undefined;
    const linear = attempt.kind === "dispatch" && attempt.place.linear;
    const receipt = [
      h("p", "good send-step", icon("ready", 17), "Dispatched by Jig"),
      h(
        "p",
        "",
        label
          ? `Jig dispatched ${attempt.target}, but ${label} was not added on GitHub. ${reason}`
          : reason,
      ),
      ...unreadNote(attempt),
    ];
    if (offer.recoveryAllowed === false) return receipt;
    const access = !linear && offer.repo ? this.#access(offer.repo) : undefined;
    const add =
      !access && label && !labelUncertain
        ? [
            this.#action(`Add label ${label}`, () =>
              this.#task.run(() => this.#writes.addPickupLabel(offer.subject)),
            ),
          ]
        : [];
    const check = labelUncertain
      ? [
          this.#action("Check GitHub", () =>
            this.#task.run(() => this.#writes.reconcile(offer.subject)),
          ),
        ]
      : [];
    return [...receipt, ...(access ? [access] : add), ...check];
  }

  #sentHeadline(
    outcome: Extract<Outcome, { state: "sent" }>,
    hosted: boolean,
  ): string {
    if (outcome.attempt.kind === "answer")
      return "Answer sent · Accepted by GitHub";
    if (!hosted) return "Accepted by GitHub";
    if (outcome.attempt.place.linear)
      return "Dispatched by Jig · Linear pickup label confirmed";
    return outcome.requests > 0
      ? "Dispatched by Jig · Label added on GitHub"
      : "Dispatched by Jig";
  }

  #settled(
    offer: SendOffer,
    outcome: Exclude<Outcome, { state: "refused" }>,
  ): HTMLElement[] {
    if (outcome.state === "sending" || outcome.state === "writing")
      return [h("p", "", "Sending…")];
    if (outcome.state === "hub-unknown")
      return [
        h("h3", "", "Dispatch outcome unknown"),
        h("p", "", outcome.reason),
        ...(offer.recoveryAllowed === false
          ? []
          : [
              this.#action("Repeat the same dispatch", () =>
                this.#task.run((signal) =>
                  this.#writes.retryHubDispatch(offer.subject, signal),
                ),
              ),
            ]),
      ];
    if (outcome.state === "unlabelled") return this.#unlabelled(offer, outcome);
    const { sender, target, kind } = outcome.attempt;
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
          "Clear this only after checking GitHub yourself. Jig checks again before sending.",
        ),
        this.#action("Clear this attempt", () => {
          this.#writes.discard(offer.subject);
          this.#render();
        }),
      ];
    const hosted = kind === "dispatch" && outcome.attempt.hosted === true;
    const label = answerLabel(outcome.attempt);
    return [
      ...(kind === "answer" ? [h("h3", "", "Decision receipt")] : []),
      ...(label ? [h("strong", "", `You · ${label}`)] : []),
      h(
        "p",
        "good send-step",
        icon("ready", 17),
        this.#sentHeadline(outcome, hosted),
      ),
      h(
        "p",
        "",
        hosted && !sender.login
          ? `Dispatched ${target} through Jig.`
          : `Sent to ${target} as ${sender.login} · ${requestCount(outcome.requests)}. `,
        outcome.url && sourceLink("Open comment", outcome.url),
      ),
      ...unreadNote(outcome.attempt),
      h("p", "muted", offer.pending),
    ];
  }

  #confirm(prepared: PreparedWrite): HTMLElement[] {
    const { kind, sender, target, warning, write, requests } = prepared;
    const hosted = kind === "dispatch" && prepared.hosted === true;
    const option = picked(prepared);
    const answer = answerLabel(prepared) !== undefined;
    return [
      h(
        "h3",
        "",
        answer
          ? "Confirm your answer"
          : hosted
            ? "Confirm dispatch"
            : "Confirm what is sent",
      ),
      ...(option
        ? [
            h(
              "div",
              "answer-picked",
              h("strong", "", option.name),
              h("p", "", ...proseLine(option.summary)),
            ),
          ]
        : []),
      h(
        "p",
        "",
        hosted
          ? sender.login
            ? `${target} · label as ${sender.login}.`
            : `${target}.`
          : `To ${target} as ${sender.login}.`,
      ),
      ...(warning ? [h("p", "notice", warning)] : []),
      // Exactly what is sent. The record at its end, which GitHub hides, stands
      // back as the HTML comment it is.
      h(
        "pre",
        "command-text",
        ...(kind === "answer" ? highlighted(write, "html") : [write]),
      ),
      ...(requests > 0
        ? [h("p", "muted", `Checked with ${requestCount(requests)}.`)]
        : []),
      h(
        "div",
        "detail-actions",
        this.#action(answer ? "Edit answer" : "Cancel", () => {
          this.cancel();
          this.#render();
        }),
        this.#action(
          hosted ? "Confirm dispatch" : `Send as ${sender.login}`,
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
    const needsToken = offer.needsToken !== false && offer.repo !== undefined;
    const access = needsToken ? this.#access(offer.repo as string) : undefined;
    const notice = fault ? h("p", "muted", fault) : access;
    if (notice && offer.hideWhenBlocked) return [notice];
    const label = this.#task.busy ? "Checking…" : offer.action;
    const press = this.#action(
      label,
      () => this.#prepare(offer),
      "button primary",
      !notice,
    );
    return notice ? [notice, press] : [press];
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
