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
import { isRunning } from "./record-presentation.ts";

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
// A host learns of a hold or stop from its lease, so neither may read as if it
// ended the work at once.
const running =
  "An attempt that is already running goes on until its host renews its lease or the lease ends.";
const notes: Record<Verb, string> = {
  hold: `Blocks new work until someone releases it. ${running}`,
  stop: `Blocks new work until a person releases it. ${running}`,
  release: "Lets the Hub consider this work again. It may not start at once.",
  retry: "Asks the Hub to check this work again. It may not start at once.",
};
const reasonUse =
  "The Hub keeps the reason to explain this request later. Its administrator can remove the text. Leave out passwords and personal details.";
/** The reason the Hub keeps where a person gives none. */
const NO_REASON = "Asked from the dashboard";
const quick: Record<
  "stop" | "hold" | "release" | "retry",
  { readonly open: string; readonly ask: string; readonly send: string }
> = {
  stop: {
    open: "Stop attempt",
    ask: "Stop this attempt? Its host ends it when it next renews its lease, or when the lease ends. Nothing starts again until a person releases it.",
    send: "Stop it",
  },
  hold: {
    open: "Hold",
    ask: "Hold this work? Its host ends the attempt when it next renews its lease, or when the lease ends. Nothing starts again until someone releases it.",
    send: "Hold it",
  },
  retry: {
    open: "Retry follow-up",
    ask: "Ask the Hub for another follow-up attempt?",
    send: "Retry it",
  },
  release: {
    open: "Release",
    ask: "Release this hold? Once released, the Hub may offer a new attempt if attempts remain; otherwise grant a retry afterwards.",
    send: "Release it",
  },
};
type Quick = keyof typeof quick;

const noAttemptsLeft = (row: ViewerRowUpdate | undefined): boolean =>
  !!row?.reason && /\bNo attempts remain\./.test(row.reason);

const followupDone = (reason: string): boolean =>
  /\bfollow-up is done\b/i.test(reason);

const followupExhausted = (reason: string): boolean =>
  /\bfollow-up failed too often\b/i.test(reason);

const roundsExhausted = (reason: string): boolean =>
  /\bused its \d+ rounds\b|Two repair rounds in a row/i.test(reason);

function releaseAsk(row: ViewerRowUpdate | undefined): string {
  const reason = row?.reason ?? "";
  if (noAttemptsLeft(row))
    return "Release this hold? No attempts remain, so releasing does not start a new attempt; grant a retry afterwards if you want another attempt.";
  if (row?.state === "merged" || /\bfollow-up\b/i.test(reason)) {
    if (followupDone(reason))
      return "Release this hold? The follow-up is already done, so releasing does not start a new attempt.";
    return followupExhausted(reason)
      ? "Release this hold? Automatic follow-ups are exhausted, so releasing does not start a new attempt; grant a retry afterwards if you want another follow-up."
      : "Release this hold? Once released, the Hub may resume or offer a follow-up only if follow-up attempts remain; otherwise grant a retry afterwards.";
  }
  if (row?.prNumber !== undefined)
    return roundsExhausted(reason)
      ? "Release this hold? Automatic repair rounds are exhausted, so releasing does not start a new round by itself."
      : "Release this hold? Once released, the Hub may offer another repair round only if the pull request still needs one and rounds remain.";
  return quick.release.ask;
}

/** What one press can ask for where the work stands now. */
function quickVerbs(row: ViewerRowUpdate, human: boolean): readonly Quick[] {
  if (isRunning(row)) return human ? ["stop", "hold"] : ["hold"];
  if (blocked(row)) return human ? ["release"] : [];
  if (
    row.state === "merged" &&
    /\bFollow-up attempt \d+ failed\./.test(row.reason ?? "")
  )
    return ["retry"];
  return row.state === "blocked" &&
    row.prNumber === undefined &&
    noAttemptsLeft(row)
    ? ["retry"]
    : [];
}

function verbsFor(
  row: ViewerRowUpdate | undefined,
  inboxId: string | undefined,
  human: boolean,
): readonly Quick[] {
  if (!row) return [];
  if (inboxId?.startsWith("refused:"))
    return blocked(row) && human ? ["release"] : [];
  if (inboxId !== undefined) return ["retry"];
  return quickVerbs(row, human);
}

const blocked = ({ blockerKinds = [] }: ViewerRowUpdate): boolean =>
  blockerKinds.includes("stopped") || blockerKinds.includes("hold");

/** Whether the row itself shows what was asked, which says it best. */
function isShown({ verb }: Intent, row: ViewerRowUpdate): boolean {
  if (verb === "release") return !blocked(row);
  if (verb === "retry") return false;
  return !!row.blockerKinds?.includes(verb === "stop" ? "stopped" : "hold");
}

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
  readonly root = h("div", "hub-actions");
  readonly #quick = h("div", "quick-actions");
  readonly #quickReason = h("input");
  #asking: Quick | undefined;
  #quickKey = "";
  /** This Hub does not answer for a request. The row shows what came of it. */
  #noOutcomes = false;
  readonly #viewer: LiveViewer;
  readonly #verb = h("select");
  readonly #scope = h("select");
  readonly #reason = h("input");
  readonly #note = h("p", "muted");
  readonly #submit = button("Ask the Hub", "button");
  readonly #status = h("div", "hub-status");
  readonly #scopeField: HTMLElement;
  readonly #more: HTMLElement;
  readonly #intents = new Map<string, Intent>();
  #row: ViewerRowUpdate | undefined;
  #inboxId: string | undefined;
  #human = false;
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
    this.#quickReason.type = "text";
    this.#quickReason.maxLength = 256;
    this.#quickReason.placeholder = "Optional";
    this.#quick.tabIndex = -1;
    this.#more = h(
      "details",
      "facets",
      h("summary", "", "More requests"),
      form,
    );
    this.root.append(this.#quick, this.#status, this.#more);
    this.#describe();
  }

  update(
    state: LiveState,
    row: ViewerRowUpdate | undefined,
    inboxId?: string,
  ): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.#epoch = state.scopeEpoch;
      this.#intents.clear();
    }
    if (row?.workId !== this.#row?.workId || inboxId !== this.#inboxId) {
      this.dispose();
      this.#reason.value = "";
      this.#quickReason.value = "";
      this.#asking = undefined;
    }
    const asked = row && this.#intents.get(row.workId);
    if (asked && asked.state !== "sending" && isShown(asked, row))
      this.#intents.delete(row.workId);
    this.#row = row;
    this.#inboxId = inboxId;
    this.#human = state.authority?.principalKind === "human";
    this.#more.hidden = inboxId !== undefined;
    this.root.hidden =
      !row || !state.authority?.capabilities.includes("work.operate");
    const recorded = this.#intent?.state === "recorded";
    if (
      recorded &&
      !this.#unanswered &&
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
  get #unanswered(): boolean {
    return this.#noOutcomes || this.#viewer.state.view?.listed !== undefined;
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
    const reason = this.#reason.value.trim();
    if (this.#inboxId || (this.#reason.required && !reason)) return;
    this.#ask(this.#selected(), reason, this.#scope.value as StopScope);
  }

  #ask(verb: Verb, reason: string, scope: StopScope): void {
    const row = this.#row;
    if (!row || this.#task.busy) return;
    const { workId } = row;
    const idempotencyKey = randomHex(16);
    const bound = {
      workId,
      idempotencyKey,
      expectedEvidenceRevision: row.evidenceRevision,
    };
    const note = reason ? { reason } : {};
    const expectedInboxId = this.#inboxId?.startsWith("refused:")
      ? undefined
      : this.#inboxId;
    const viewer = this.#viewer;
    const send: Intent["send"] = {
      retry: (signal: AbortSignal) =>
        viewer.change(
          "work.retry",
          {
            ...bound,
            ...note,
            ...(expectedInboxId === undefined ? {} : { expectedInboxId }),
          },
          signal,
        ),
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
        this.#quickReason.value = "";
        if (this.#row && isShown(intent, this.#row))
          this.#intents.delete(intent.workId);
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
      try {
        intent.state = (await this.#viewer.request(requestId, signal)).state;
      } catch (error) {
        if (!(error instanceof ViewerError) || error.code !== "not-found")
          throw error;
        this.#noOutcomes = true;
      }
    });
  }

  #paint(): void {
    const live = this.#viewer.state.phase === "live";
    const intent = this.#intent;
    const waiting = intent?.state === "sending" || intent?.state === "unknown";
    this.#submit.disabled = !live || this.#task.busy || waiting;
    this.#paintQuick(live && !this.#task.busy && !waiting);
    const { message, busy } = this.#task;
    const painted = JSON.stringify([live, busy, message, intent]);
    if (painted === this.#painted) return;
    this.#painted = painted;
    const content: HTMLElement[] = [];
    if (message) content.push(h("p", "form-error", message));
    if (intent) content.push(...this.#describeIntent(intent, live));
    replaceWithFocus(this.#status, ...content);
  }

  /** The buttons, or the question one of them asks before it sends. */
  #paintQuick(ready: boolean): void {
    const inboxId = this.#inboxId;
    const verbs = verbsFor(this.#row, inboxId, this.#human);
    const issueRetry =
      inboxId !== undefined
        ? inboxId.startsWith("exhausted:")
        : this.#row?.state === "blocked" && this.#row.prNumber === undefined;
    if (this.#asking && !verbs.includes(this.#asking)) this.#asking = undefined;
    const asking = this.#asking;
    const askText =
      asking === "release"
        ? releaseAsk(this.#row)
        : asking === "retry" && issueRetry
          ? "Ask the Hub for another attempt?"
          : asking
            ? quick[asking].ask
            : "";
    const key = JSON.stringify([verbs, asking, ready, issueRetry, askText]);
    if (key === this.#quickKey) return;
    this.#quickKey = key;
    this.#quick.hidden = verbs.length === 0;
    const act = (text: string, style: string, work: () => void) => {
      const control = button(text, style);
      control.dataset.focus = text;
      control.disabled = !ready;
      control.addEventListener("click", work);
      return control;
    };
    const turn = (to: Quick | undefined) => {
      this.#asking = to;
      this.#paintQuick(ready);
    };
    if (!asking) {
      replaceWithFocus(
        this.#quick,
        ...verbs.map((verb) =>
          act(
            verb === "retry" && issueRetry ? "Retry" : quick[verb].open,
            "button",
            () => {
              turn(verb);
              // The question's way out, so a second press sends nothing.
              this.#quick.querySelector<HTMLElement>("button.subtle")?.focus();
            },
          ),
        ),
      );
      return;
    }
    replaceWithFocus(
      this.#quick,
      h("p", "", askText),
      h("label", "facet-field", "Reason", this.#quickReason),
      act(quick[asking].send, "button primary", () => {
        if (inboxId !== this.#inboxId) return;
        const reason = this.#quickReason.value.trim() || NO_REASON;
        this.#asking = undefined;
        this.#ask(asking, reason, "attempt");
      }),
      act("Cancel", "button subtle", () => {
        turn(undefined);
        this.#quick.querySelector("button")?.focus();
      }),
    );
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
      ...(intent.state === "recorded" && !this.#unanswered
        ? [act("Check outcome", () => this.#follow())]
        : []),
    ];
  }
}
