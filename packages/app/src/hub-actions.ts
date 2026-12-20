// Scope: the changes a person asks the Hub for (OP-VIEW-09 to OP-VIEW-13).
// One intent keeps one idempotency key until its answer is known, so a lost
// reply is repeated rather than requested twice. A recorded request is not a
// completed one: its outcome is read back with `request.show`.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { button, choice, h, replaceWithFocus, words } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { OneTask } from "./one-task.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";

type Verb = "retry" | "hold" | "release" | "stop";
type StopScope = "drive" | "attempt" | "pickup" | "followup" | "steward";
interface Intent {
  readonly workId: string;
  readonly verb: Verb;
  readonly send: (signal: AbortSignal) => Promise<{
    requestId: string;
    state: string;
  }>;
  /** `sending`, `unknown`, or the state the Hub last reported. */
  state: string;
  requestId?: string;
  /** The Hub paused, perhaps while it recorded this, until it has recovered. */
  paused?: boolean;
}

const labels: Record<Verb, string> = {
  hold: "Hold",
  stop: "Stop",
  release: "Release a hold or stop",
  retry: "Evaluate again",
};
// The Hub signals no host yet, so a hold or stop must not read as if it did.
const running = "It does not interrupt work that is already running.";
const notes: Record<Verb, string> = {
  hold: `Blocks new work until someone releases it. ${running}`,
  stop: `Blocks new work until a person releases it. ${running}`,
  release: "Lets the Hub consider this work again. It may not start at once.",
  retry: "Asks the Hub to check this work again. It may not start at once.",
};
const reasonUse =
  "The Hub keeps the reason to explain this request later. Its administrator can remove the text. Leave out passwords and personal details.";
const scopes: Record<StopScope, string> = {
  drive: "This drive",
  attempt: "The current attempt",
  pickup: "Pickup stage",
  followup: "Follow-up stage",
  steward: "Steward stage",
};
const outcomes: Record<string, string> = {
  recorded: "recorded. The Hub has not applied it yet.",
  applied: "applied.",
  superseded: "replaced by a later change.",
  rejected: "rejected. Review the latest evidence.",
  expired: "expired without taking effect.",
};

export class HubActions {
  readonly root = h("details", "facets hub-actions");
  readonly #viewer: LiveViewer;
  readonly #verb = h("select");
  readonly #scope = h("select");
  readonly #reason = h("input");
  readonly #note = h("p", "muted");
  readonly #submit = button("Ask the Hub", "button");
  readonly #status = h("div", "hub-status");
  readonly #scopeField: HTMLElement;
  readonly #intents = new Map<string, Intent>();
  #row: ViewerRowUpdate | undefined;
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) =>
      diagnostic(
        error,
        this.#intent
          ? "The Hub did not confirm this."
          : error instanceof ViewerError && error.code === "not-found"
            ? "Nothing to change: this work was never offered to a host, or this Hub does not take the request yet."
            : "The Hub refused this.",
      ),
  );
  #version = -1;
  #epoch = 0;
  #painted = "";

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    for (const [verb, label] of Object.entries(labels))
      this.#verb.append(choice(verb, label));
    for (const [scope, label] of Object.entries(scopes))
      this.#scope.append(choice(scope, label));
    this.#reason.type = "text";
    const reasonNote = h("p", "muted", reasonUse);
    reasonNote.id = "hub-reason-note";
    this.#reason.setAttribute("aria-describedby", reasonNote.id);
    this.#scopeField = h("label", "facet-field", "Stop", this.#scope);
    this.#status.setAttribute("role", "status");
    this.#status.tabIndex = -1;
    const form = h(
      "form",
      "facet-grid",
      h("label", "facet-field", "Action", this.#verb),
      this.#scopeField,
      h("label", "facet-field", "Reason", this.#reason),
      reasonNote,
      this.#note,
      this.#submit,
    );
    this.#submit.type = "submit";
    this.#verb.addEventListener("change", () => this.#describe());
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.#start();
    });
    this.root.append(
      h("summary", "", "Hold, stop or retry"),
      form,
      this.#status,
    );
    this.#describe();
  }

  update(state: LiveState, row: ViewerRowUpdate | undefined): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.#epoch = state.scopeEpoch;
      this.#intents.clear();
    }
    if (row?.workId !== this.#row?.workId) {
      this.dispose();
      this.#reason.value = "";
    }
    this.#row = row;
    this.root.hidden =
      !row || !state.authority?.capabilities.includes("work.operate");
    const recorded = this.#intent?.state === "recorded";
    if (
      recorded &&
      !this.#listed &&
      state.phase === "live" &&
      state.dataVersion !== this.#version
    )
      this.#follow();
    this.#version = state.dataVersion;
    this.#paint();
  }

  dispose(): void {
    this.#task.stop();
  }

  get #intent(): Intent | undefined {
    return this.#row && this.#intents.get(this.#row.workId);
  }

  /** A Hub without feeds cannot be asked for a request's outcome either. The
   * record's own state shows it. */
  get #listed(): boolean {
    return this.#viewer.state.view?.listed !== undefined;
  }

  #selected(): Verb {
    return this.#verb.value as Verb;
  }

  #describe(): void {
    const verb = this.#selected();
    this.#scopeField.hidden = verb !== "stop";
    this.#reason.required = verb === "hold" || verb === "stop";
    this.#reason.maxLength = verb === "retry" || verb === "stop" ? 256 : 512;
    this.#note.textContent = notes[verb];
  }

  #start(): void {
    const row = this.#row;
    const reason = this.#reason.value.trim();
    if (!row || this.#task.busy || (this.#reason.required && !reason)) return;
    const { workId } = row;
    const verb = this.#selected();
    const idempotencyKey = randomHex(16);
    const bound = {
      workId,
      idempotencyKey,
      expectedEvidenceRevision: row.evidenceRevision,
    };
    const note = reason ? { reason } : {};
    const scope = this.#scope.value as StopScope;
    const viewer = this.#viewer;
    const send: Intent["send"] = {
      retry: (signal: AbortSignal) =>
        viewer.change("work.retry", { ...bound, ...note }, signal),
      hold: (signal: AbortSignal) =>
        viewer.change("work.hold", { ...bound, reason }, signal),
      release: (signal: AbortSignal) =>
        viewer.change("work.release", { ...bound, ...note }, signal),
      stop: (signal: AbortSignal) =>
        viewer.change(
          "work.stop",
          scope === "drive" || scope === "attempt"
            ? { scope, workId, idempotencyKey, reason }
            : { scope: "stage", stage: scope, workId, idempotencyKey, reason },
          signal,
        ),
    }[verb];
    const intent: Intent = { workId, verb, send, state: "sending" };
    this.#intents.set(workId, intent);
    this.#submitIntent(intent);
  }

  #submitIntent(intent: Intent): void {
    const first = intent.state !== "unknown";
    intent.state = "sending";
    this.#task.run(async (signal) => {
      try {
        const reply = await intent.send(signal);
        intent.requestId = reply.requestId;
        intent.state = reply.state;
        this.#reason.value = "";
      } catch (error) {
        // A refused first request recorded nothing. The Hub looks a repeat's
        // key up before the revision, so a stale one was never recorded either;
        // another refusal of a repeat says nothing about the one before it.
        if (
          error instanceof ViewerRefusal &&
          (first || error.code === "stale-revision")
        )
          this.#intents.delete(intent.workId);
        else {
          intent.state = "unknown";
          intent.paused =
            error instanceof ViewerError && error.code === "recovery-paused";
        }
        throw error;
      }
    });
  }

  #follow(): void {
    const intent = this.#intent;
    const { requestId } = intent ?? {};
    if (!intent || !requestId) return;
    this.#task.run(async (signal) => {
      intent.state = (await this.#viewer.request(requestId, signal)).state;
    });
  }

  #paint(): void {
    const live = this.#viewer.state.phase === "live";
    const intent = this.#intent;
    const waiting = intent?.state === "sending" || intent?.state === "unknown";
    this.#submit.disabled = !live || this.#task.busy || waiting;
    const { message, busy } = this.#task;
    const painted = JSON.stringify([live, busy, message, intent]);
    if (painted === this.#painted) return;
    this.#painted = painted;
    const content: HTMLElement[] = [];
    if (message) content.push(h("p", "form-error", message));
    if (intent) content.push(...this.#describeIntent(intent, live));
    replaceWithFocus(this.#status, ...content);
  }

  #describeIntent(intent: Intent, live: boolean): HTMLElement[] {
    const name = words(intent.verb);
    const act = (text: string, work: () => void) => {
      const control = button(text);
      control.dataset.focus = text;
      control.disabled = !live || this.#task.busy;
      control.addEventListener("click", work);
      return control;
    };
    if (intent.state === "sending") return [h("p", "", `${name}: sending…`)];
    if (intent.state === "unknown")
      return [
        h(
          "p",
          "",
          intent.paused
            ? `${name}: the Hub takes no changes while it recovers, and this one may or may not be recorded. Repeat it once the Hub has recovered. It is never recorded twice.`
            : `${name}: the Hub's answer did not arrive, so it may or may not be recorded.`,
        ),
        act("Repeat the same request", () => this.#submitIntent(intent)),
      ];
    const blocks = intent.verb === "hold" || intent.verb === "stop";
    const outcome =
      blocks && intent.state === "recorded"
        ? `recorded. It blocks new work. ${running}`
        : (outcomes[intent.state] ?? words(intent.state));
    return [
      h("p", "", `${name}: ${outcome}`),
      ...(intent.state === "recorded" && !this.#listed
        ? [act("Check outcome", () => this.#follow())]
        : []),
    ];
  }
}
