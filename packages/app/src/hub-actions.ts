// Scope: the changes a person asks the Hub for (OP-VIEW-09 to OP-VIEW-13).
// One intent keeps one idempotency key until its answer is known, so a lost
// reply is repeated rather than requested twice. A recorded request is not a
// completed one: its outcome is read back with `request.show`.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { button, choice, h, link, replaceWithFocus, words } from "./dom.ts";
import {
  HoldChoice,
  type NamedHold,
  namedHolds,
  UNNAMED_HOLDS,
} from "./hold-choice.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { OneTask } from "./one-task.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";
import { isRunning } from "./record-presentation.ts";
import { ROUND_PRESSES } from "./round-card.ts";
import { relayHref } from "./routes.ts";

type Verb = "retry" | "hold" | "release" | "stop";

/** Whether the Hub takes a request on work of this repository: from who may
 * read and operate it there. A Hub names the repositories to act in only when
 * they are not all that the person reads. */
export const mayOperate = ({ authority }: LiveState, repoId: string): boolean =>
  authority?.capabilities.includes("work.operate") === true &&
  authority.capabilities.includes("work.read") &&
  (authority.operateRepositories?.includes(repoId) ?? true);

type StopScope = "drive" | "attempt" | "pickup" | "followup" | "steward";
/** What settles an Inbox item: one request, or for a pull request whose rounds
 * stopped, one more round or a stop. */
interface Settles {
  readonly verb: "retry" | "release" | "round";
  readonly inboxId: string;
  /** The occurrence of a stopped-repair item that a request belongs to. */
  readonly occurrence?: string;
  /** The hold a refused item stands for: a release lifts this one alone. */
  readonly holdId?: string;
  /** What a request for one more round names, while one could start. */
  readonly oneMore?: string;
}
interface Intent {
  readonly key: string;
  readonly workId: string;
  readonly verb: Verb;
  /** The one hold or stop that a release names. */
  readonly holdId?: string;
  /** What the pressed button of a stopped pull request's card said. */
  readonly round?: string;
  /** The stopped-repair occurrence this request belongs to while still listed. */
  readonly occurrence?: string;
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
  "An attempt that is already running goes on until its machine renews its lease or the lease ends.";
const notes: Record<Verb, string> = {
  hold: `Blocks new work until someone releases it. ${running}`,
  stop: `Blocks new work until a person releases it. ${running}`,
  release: "Lets Jig consider this work again. It may not start at once.",
  retry: "Asks Jig to check this work again. It may not start at once.",
};
const reasonUse =
  "Jig keeps the reason to explain this request later. Its administrator can remove the text. Leave out passwords and personal details.";
/** The reason the Hub keeps where a person gives none. */
const NO_REASON = "Asked from the dashboard";
const quick: Record<
  "stop" | "hold" | "release" | "retry",
  { readonly open: string; readonly ask: string; readonly send: string }
> = {
  stop: {
    open: "Stop attempt",
    ask: "Its machine ends it when it next renews its lease, or when the lease ends. Nothing starts again until a person releases it.",
    send: "Stop it",
  },
  hold: {
    open: "Hold",
    ask: "Hold this work? Its machine ends the attempt when it next renews its lease, or when the lease ends. Nothing starts again until someone releases it.",
    send: "Hold it",
  },
  retry: {
    open: "Retry follow-up",
    ask: "Ask Jig for another follow-up attempt?",
    send: "Retry it",
  },
  release: {
    open: "Release",
    ask: "Release this work? Jig may offer it to a machine again.",
    send: "Release it",
  },
};
type Quick = keyof typeof quick;
/** One quick button, and the hold, the attempt or the round it is about. */
interface Choice {
  readonly verb: Quick;
  readonly hold?: NamedHold;
  readonly attempt?: number;
  /** What a request for one more round names: the commit shown then. */
  readonly oneMore?: string;
}

const releasesOf = ({ holds = [] }: ViewerRowUpdate): readonly Choice[] =>
  namedHolds(holds).map((hold) => ({ verb: "release", hold }));

/** `verb` on the row's newest attempt, where the Hub says which one that is. */
const onAttempt = (
  verb: "stop" | "retry",
  { attempt }: ViewerRowUpdate,
): readonly Choice[] => (attempt === undefined ? [] : [{ verb, attempt }]);

const noAttemptsLeft = ({ reason = "" }: ViewerRowUpdate): boolean =>
  /\bNo attempts remain\./.test(reason);

/** What a release leads to once no hold or stop is left. */
function afterRelease(row: ViewerRowUpdate): string {
  const { state, prNumber, reason = "" } = row;
  if (noAttemptsLeft(row))
    return "No attempts remain, so this starts no new attempt. Ask for a retry afterwards if you want one.";
  if (state === "merged" || /\bfollow-up\b/i.test(reason)) {
    if (/\bfollow-up is done\b/i.test(reason))
      return "The follow-up is already done, so this starts no new attempt.";
    return /\bfollow-up failed too often\b/i.test(reason)
      ? "Automatic follow-ups are exhausted, so this starts no new attempt. Ask for a retry afterwards if you want one."
      : "If none is left, Jig may go on with the follow-up while attempts remain.";
  }
  if (prNumber === undefined)
    return "If none is left, Jig may offer this work to a machine again.";
  return /\bused its \d+ rounds\b|Two repair rounds in a row/i.test(reason)
    ? "Automatic repair rounds are exhausted, so this starts no new round by itself."
    : "If none is left, Jig may offer another repair round while the pull request needs one and rounds remain.";
}

/** Several releases say on the button what each one lifts. */
const openText = ({ verb, hold }: Choice, several: boolean): string =>
  hold && several ? `Release ${hold.name}` : quick[verb].open;

function askText(
  { verb, hold, attempt }: Choice,
  row: ViewerRowUpdate,
): string {
  if (hold)
    return `Release ${hold.name}? Any other hold or stop stays. ${afterRelease(row)}`;
  return verb === "stop"
    ? `Stop attempt ${attempt}? ${quick.stop.ask}`
    : quick[verb].ask;
}

/** An issue whose attempts are spent and that nothing holds. */
const isSpent = (row: ViewerRowUpdate): boolean =>
  row.state === "blocked" && row.prNumber === undefined && noAttemptsLeft(row);

/** An issue that stays open after its pull request was merged, where nothing
 * holds it and no attempt is left. */
const isRestOpen = (row: ViewerRowUpdate): boolean =>
  row.prNumber === undefined &&
  /\bThe rest of the issue is still open\./.test(row.reason ?? "");

/** What one press can ask for where the work stands now. The Hub takes a stop
 * and a release from a person alone. */
function quickChoices(row: ViewerRowUpdate, human: boolean): readonly Choice[] {
  if (isRunning(row))
    return [...(human ? onAttempt("stop", row) : []), { verb: "hold" }];
  if (blocked(row)) return human ? releasesOf(row) : [];
  return isSpent(row) ||
    (human && isRestOpen(row)) ||
    (row.state === "merged" &&
      /\bFollow-up attempt \d+ failed\./.test(row.reason ?? ""))
    ? onAttempt("retry", row)
    : [];
}

/** What settles the item: a release only while its own hold is in force. */
const settling = (
  { verb, holdId, oneMore }: Settles,
  row: ViewerRowUpdate | undefined,
): readonly Choice[] => {
  if (verb === "retry") return [{ verb }];
  if (verb === "round")
    return [
      ...(oneMore ? [{ verb: "retry", oneMore } as const] : []),
      { verb: "stop" },
    ];
  return row
    ? releasesOf(row).filter(({ hold }) => hold?.holdId === holdId)
    : [];
};

const same = (a: Choice | undefined, b: Choice | undefined): boolean =>
  a?.verb === b?.verb &&
  a?.hold?.holdId === b?.hold?.holdId &&
  a?.attempt === b?.attempt &&
  a?.oneMore === b?.oneMore;

const blocked = ({ blockerKinds = [] }: ViewerRowUpdate): boolean =>
  blockerKinds.includes("stopped") || blockerKinds.includes("hold");

/** Whether the row itself shows what was asked, which says it best. */
function isShown({ verb, holdId }: Intent, row: ViewerRowUpdate): boolean {
  if (verb === "release")
    return row.holds
      ? !row.holds.some((hold) => hold.holdId === holdId)
      : !blocked(row);
  if (verb === "retry") return false;
  return !!row.blockerKinds?.includes(verb === "stop" ? "stopped" : "hold");
}

const scopes: Record<StopScope, string> = {
  drive: "This drive",
  attempt: "The newest attempt",
  pickup: "Pickup stage",
  followup: "Follow-up stage",
  steward: "Steward stage",
};
const NO_ATTEMPT =
  "Jig names no attempt of this work, so there is none to ask this about.";
const OTHER_ATTEMPT =
  "Another attempt has started since you chose. Choose again.";
const OTHER_COMMIT =
  "A new commit was pushed while this question was open, so it closed and nothing was sent.";
const outcomes: Record<string, string> = {
  recorded: "recorded. Jig has not applied it yet.",
  applied: "applied.",
  superseded: "replaced by a later change.",
  rejected: "rejected. Review the latest evidence.",
  expired: "expired without taking effect.",
};

const named =
  "Jig refused this: it did not take what this page named. Reload the page and look again.";
/** What a refusal means and what to do about it. */
const refusals: Readonly<Record<string, string>> = {
  "not-found":
    "Nothing to change: this work was never offered to a machine, or Jig does not take this request yet.",
  "invalid-request": named,
  "stale-revision":
    "Jig refused this: the work changed since this page showed it. Look at it again.",
};
/** A retry always names its attempt, so these are about the work itself. */
const retryRefusals: Readonly<Record<string, string>> = {
  "work-stopped":
    "A hold or stop blocks this retry. In Work, use Release a hold or stop, or release a related or wider control at its source (or ask whoever runs the hub). If a label holds the issue, remove it in the tracker, or ask the repository administrator to fix an invalid hold-label policy. Only a person can release a stop. Then choose Evaluate again or retry from Inbox.",
  "budget-exhausted":
    "Jig gives no further attempt now: one is open or running already, or the issue or its pull request has moved on. Look at it again in Work.",
  "hub-busy": "Jig was busy and did not take this. Press again in a moment.",
};

function refusedText(error: unknown, verb: Verb | undefined): string {
  const code = error instanceof ViewerError ? error.code : "";
  return (
    (verb === "retry" ? retryRefusals[code] : undefined) ??
    (verb !== "retry" && code === "work-stopped" ? named : refusals[code]) ??
    diagnostic(error, "Jig refused this.")
  );
}

/** `round` is what the button of a stopped pull request's card said. */
type Recorded = (workId: string, verb: Verb, round?: string) => void;

const RETRY_PRESS = { open: "Retry", ask: "Ask Jig for another attempt?" };
const REST_PRESS = {
  open: "Resume the rest",
  ask: "Ask Jig for another attempt at the rest of this issue? It starts when you dispatch it, or by the pickup label.",
};

export class HubActions {
  readonly root = h("div", "hub-actions");
  readonly #quick = h("div", "quick-actions");
  readonly #quickReason = h("input");
  #asking: Choice | undefined;
  /** A push closed the question, until another one is opened. */
  #overtaken = false;
  /** What the last request asked for, which a refusal is about. */
  #asked: Verb | undefined;
  #quickKey = "";
  /** This Hub does not answer for a request. The row shows what came of it. */
  #noOutcomes = false;
  readonly #viewer: LiveViewer;
  readonly #verb = h("select");
  readonly #scope = h("select");
  readonly #reason = h("input");
  readonly #note = h("p", "muted");
  readonly #submit = button("Ask Jig", "button");
  readonly #status = h("div", "hub-status");
  readonly #scopeField: HTMLElement;
  readonly #attemptScope = choice("attempt", scopes.attempt);
  /** The form asked about an attempt that is no longer the newest. */
  #reasked = false;
  readonly #hold = new HoldChoice();
  readonly #more: HTMLElement;
  readonly #intents = new Map<string, Intent>();
  #row: ViewerRowUpdate | undefined;
  #settles: Settles | undefined;
  #human = false;
  readonly #task = new OneTask(
    () => this.#paint(),
    (error) =>
      this.#intent
        ? diagnostic(error, "Jig did not confirm this.")
        : refusedText(error, this.#asked),
  );
  #version = -1;
  #epoch = 0;
  #painted = "";

  readonly #recorded: Recorded | undefined;
  readonly #onPaint: () => void;

  /** `recorded` hears of each request the Hub has recorded, `painted` of each
   * change of what stands here. */
  constructor(
    viewer: LiveViewer,
    recorded?: Recorded,
    painted: () => void = () => undefined,
  ) {
    this.#viewer = viewer;
    this.#recorded = recorded;
    this.#onPaint = painted;
    for (const [verb, label] of Object.entries(labels))
      this.#verb.append(choice(verb, label));
    for (const [scope, label] of Object.entries(scopes))
      this.#scope.append(
        scope === "attempt" ? this.#attemptScope : choice(scope, label),
      );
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
      this.#hold.field,
      h("label", "facet-field", "Reason", this.#reason),
      reasonNote,
      this.#note,
      this.#submit,
    );
    this.#submit.type = "submit";
    this.#verb.required = true;
    for (const select of [this.#verb, this.#scope])
      select.addEventListener("change", () => {
        this.#reasked = false;
        this.#describe();
        this.#paint();
      });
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
    settles?: Settles,
  ): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.#epoch = state.scopeEpoch;
      this.#intents.clear();
    }
    this.#pruneRoundIntents(state);
    this.#turnTo(row, settles);
    this.#refreshConfirmation(row, settles);
    this.#row = row;
    this.#settles = settles;
    this.#human = state.authority?.principalKind === "human";
    this.#describe();
    const asked = row && this.#intent;
    if (asked && asked.state !== "sending" && isShown(asked, row)) {
      if (asked.round) asked.state = "applied";
      else this.#intents.delete(asked.key);
    }
    this.#more.hidden = settles !== undefined;
    this.root.hidden = !row || !mayOperate(state, row.repoId);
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

  /** Nothing begun on one item, or on one attempt, goes on with another. */
  #turnTo(
    row: ViewerRowUpdate | undefined,
    settles: Settles | undefined,
  ): void {
    if (
      row?.workId !== this.#row?.workId ||
      settles?.inboxId !== this.#settles?.inboxId
    ) {
      this.dispose();
      this.#reason.value = "";
      this.#quickReason.value = "";
      this.#asking = undefined;
      this.#overtaken = false;
      this.#reasked = false;
    } else if (row?.attempt !== this.#row?.attempt) this.#askAttemptAgain();
  }

  /** What was chosen in the form was about the attempt shown then. */
  #askAttemptAgain(): void {
    const verb = this.#selected();
    if (verb === "retry") this.#verb.selectedIndex = -1;
    else if (verb === "stop" && this.#scope.value === "attempt")
      this.#scope.selectedIndex = -1;
    else return;
    this.#reasked = true;
  }

  #refreshConfirmation(
    row: ViewerRowUpdate | undefined,
    settles: Settles | undefined,
  ): void {
    const asked = this.#asking?.oneMore;
    const pushed = !!asked && !!settles?.oneMore && asked !== settles.oneMore;
    if (pushed) this.#overtaken = true;
    if (
      pushed ||
      ((settles || this.#earlyRetry(row?.workId)) &&
        row?.evidenceRevision !== this.#row?.evidenceRevision)
    ) {
      this.#asking = undefined;
      if (!pushed) this.#quickReason.value = "";
    }
  }

  get busy(): boolean {
    return this.#task.busy;
  }

  /** The state of a request for `key` at `occurrence`, if one stands on this
   * card. */
  requestStateFor(
    key: string,
    occurrence?: string,
  ): "pending" | "settled" | undefined {
    const intent = this.#intents.get(key);
    if (!intent) return undefined;
    if (occurrence !== undefined && intent.occurrence !== occurrence)
      return undefined;
    return intent.state === "sending" ||
      intent.state === "unknown" ||
      intent.state === "recorded"
      ? "pending"
      : "settled";
  }

  /** Drop stopped-repair intents once their item leaves the Inbox or moves to
   * a newer occurrence. */
  #pruneRoundIntents(state: LiveState): void {
    const inbox = state.view?.inbox;
    if (!inbox || state.kept) return;
    for (const [key, intent] of this.#intents) {
      if (intent.occurrence === undefined || intent.state === "sending")
        continue;
      const item = inbox.get(key);
      if (!item || (item.occurrenceId ?? item.inboxId) !== intent.occurrence)
        this.#intents.delete(key);
    }
  }

  dispose(): void {
    this.#task.stop();
  }

  get #intent(): Intent | undefined {
    return (
      this.#row && this.#intents.get(this.#settles?.inboxId ?? this.#row.workId)
    );
  }

  /** A Hub without feeds cannot be asked for a request's outcome either. The
   * record's own state shows it. */
  get #unanswered(): boolean {
    return this.#noOutcomes || this.#viewer.state.view?.listed !== undefined;
  }

  /** Nothing is selected once the choice was taken back. */
  #selected(): Verb | undefined {
    return (this.#verb.value || undefined) as Verb | undefined;
  }

  /** Why the form cannot say what its request is about, where it cannot. */
  get #unnamed(): string | undefined {
    const verb = this.#selected();
    if (verb === "release") return this.#hold.none;
    return verb === "retry" && this.#row?.attempt === undefined
      ? NO_ATTEMPT
      : undefined;
  }

  #describe(): void {
    const verb = this.#selected();
    const attempt = this.#row?.attempt;
    this.#attemptScope.disabled = attempt === undefined;
    this.#attemptScope.textContent =
      attempt === undefined ? scopes.attempt : `Attempt ${attempt}`;
    this.#scopeField.hidden = verb !== "stop";
    this.#scope.required = verb === "stop";
    this.#reason.required = verb === "hold" || verb === "stop";
    this.#reason.maxLength = verb === "retry" || verb === "stop" ? 256 : 512;
    const row = this.#row;
    this.#hold.update(verb === "release", row?.holds, !!row && blocked(row));
    this.#note.textContent = this.#reasked
      ? OTHER_ATTEMPT
      : (this.#unnamed ?? (verb ? this.#noteOf(verb) : ""));
  }

  #noteOf(verb: Verb): string {
    return verb === "retry"
      ? `The newest attempt is ${this.#row?.attempt}. ${notes.retry}`
      : notes[verb];
  }

  #start(): void {
    const reason = this.#reason.value.trim();
    if (this.#settles || (this.#reason.required && !reason)) return;
    const verb = this.#selected();
    const scope = this.#scope.value as StopScope | "";
    if (!verb || this.#unnamed || (verb === "stop" && !scope)) return;
    const hold = verb === "release" ? this.#hold.chosen : undefined;
    if (verb === "release" && !hold) return;
    const attempt = this.#row?.attempt;
    this.#ask(
      {
        verb,
        ...(hold ? { hold } : {}),
        ...(attempt === undefined ? {} : { attempt }),
      },
      reason,
      scope || "drive",
    );
  }

  #ask(
    { verb, hold, attempt, oneMore }: Choice,
    reason: string,
    scope: StopScope,
  ): void {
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
    const named = hold ? { holdId: hold.holdId } : {};
    const onNamedAttempt = attempt === undefined ? {} : { attempt };
    const settles = this.#settles;
    const expectedInboxId = oneMore ?? settles?.inboxId;
    const viewer = this.#viewer;
    const send: Intent["send"] = {
      retry: (signal: AbortSignal) =>
        viewer.change(
          "work.retry",
          {
            ...bound,
            ...note,
            ...(expectedInboxId === undefined
              ? onNamedAttempt
              : { expectedInboxId }),
          },
          signal,
        ),
      hold: (signal: AbortSignal) =>
        viewer.change("work.hold", { ...bound, reason }, signal),
      release: (signal: AbortSignal) =>
        viewer.change("work.release", { ...bound, ...named, ...note }, signal),
      stop: (signal: AbortSignal) =>
        viewer.change(
          "work.stop",
          {
            ...(scope === "attempt"
              ? { scope, ...onNamedAttempt }
              : scope === "drive"
                ? { scope }
                : { scope: "stage", stage: scope }),
            workId,
            idempotencyKey,
            reason,
          },
          signal,
        ),
    }[verb];
    const key = settles?.inboxId ?? workId;
    const round = this.#roundPress(verb)?.open;
    const intent: Intent = {
      key,
      workId,
      verb,
      ...(round ? { round } : {}),
      ...(settles?.occurrence ? { occurrence: settles.occurrence } : {}),
      ...named,
      send,
      state: "sending",
    };
    this.#intents.set(key, intent);
    this.#submitIntent(intent);
  }

  #submitIntent(intent: Intent): void {
    const first = intent.state !== "unknown";
    intent.state = "sending";
    this.#asked = intent.verb;
    this.#task.run(async (signal) => {
      try {
        const reply = await intent.send(signal);
        intent.requestId = reply.requestId;
        intent.state = reply.state;
        if (signal.aborted) return;
        this.#recorded?.(intent.workId, intent.verb, intent.round);
        this.#reason.value = "";
        this.#quickReason.value = "";
        if (this.#row && isShown(intent, this.#row)) {
          if (intent.round) intent.state = "applied";
          else this.#intents.delete(intent.key);
        }
      } catch (error) {
        // A refused first request recorded nothing. The Hub looks a repeat's
        // key up before the revision, so a stale one was never recorded either;
        // another refusal of a repeat says nothing about the one before it.
        if (
          error instanceof ViewerRefusal &&
          (first || error.code === "stale-revision")
        )
          this.#intents.delete(intent.key);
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

  #earlyRetry(id: string | undefined): boolean {
    return (
      this.#viewer.state.parallelWork === true &&
      this.#viewer.openWork.confirmed(id)
    );
  }

  #paint(): void {
    const live = this.#viewer.state.phase === "live";
    const intent = this.#intent;
    const waiting = intent?.state === "sending" || intent?.state === "unknown";
    const nothing = this.#unnamed !== undefined;
    this.#submit.disabled = !live || this.#task.busy || waiting || nothing;
    const early = !this.#settles && this.#earlyRetry(this.#row?.workId);
    this.#syncQuick((live || early) && !this.#task.busy && !waiting, early);
    const { message, busy } = this.#task;
    const overtaken = this.#overtaken;
    const painted = JSON.stringify([live, busy, message, intent, overtaken]);
    if (painted === this.#painted) return;
    this.#painted = painted;
    const content: HTMLElement[] = [];
    if (message) content.push(h("p", "form-error", message));
    if (overtaken) content.push(h("p", "", OTHER_COMMIT));
    if (intent) content.push(...this.#describeIntent(intent, live));
    replaceWithFocus(this.#status, ...content);
    this.#onPaint();
  }

  /** Work shows that something holds it, on a Hub that does not say what. */
  get #namesNoHold(): boolean {
    const row = this.#row;
    return !this.#settles && !!row && blocked(row) && !row.holds;
  }

  #choices(early: boolean): readonly Choice[] {
    if (this.#settles) return settling(this.#settles, this.#row);
    if (!this.#row) return [];
    const choices = quickChoices(this.#row, this.#human);
    return early ? choices.filter(({ verb }) => verb === "retry") : choices;
  }

  /** The words of a press on the card of a pull request whose rounds stopped. */
  #roundPress(verb: Verb) {
    return this.#settles?.verb === "round" &&
      (verb === "retry" || verb === "stop")
      ? ROUND_PRESSES[verb]
      : undefined;
  }

  /** The words of a retry: another attempt, or the rest after a merge. */
  #retryPress() {
    const row = this.#row;
    if (this.#settles)
      return this.#settles.inboxId.startsWith("exhausted:")
        ? RETRY_PRESS
        : undefined;
    if (row && isRestOpen(row)) return REST_PRESS;
    return row && isSpent(row) ? RETRY_PRESS : undefined;
  }

  #roundSuppressed(): boolean {
    if (this.#settles?.verb !== "round") return false;
    if (this.#viewer.state.pause) return true;
    return (
      this.requestStateFor(this.#settles.inboxId, this.#settles.occurrence) !==
      undefined
    );
  }

  #syncQuick(ready: boolean, early: boolean): void {
    if (this.#roundSuppressed()) {
      if (this.#quickKey === "round-suppressed") return;
      this.#quickKey = "round-suppressed";
      this.#quick.hidden = true;
      replaceWithFocus(this.#quick);
      return;
    }
    this.#paintQuick(ready, early);
  }

  /** The buttons, or the question one of them asks before it sends. */
  #paintQuick(ready: boolean, early = false): void {
    const settles = this.#settles;
    const choices = this.#choices(early);
    const row = this.#row;
    const retry = this.#retryPress();
    const press = (verb: Verb) =>
      this.#roundPress(verb) ?? (verb === "retry" ? retry : undefined);
    const question = (choice: Choice): string =>
      press(choice.verb)?.ask ?? (row ? askText(choice, row) : "");
    // A question about a hold or a commit that is gone is not asked about
    // another.
    this.#asking = choices.find((one) => same(one, this.#asking));
    const asking = this.#asking;
    const elsewhere = settles && choices.length === 0;
    const unnamed = this.#namesNoHold;
    const exact = !!settles || early;
    const revision = exact && this.#row?.evidenceRevision;
    const key = JSON.stringify([
      choices,
      asking && question(asking),
      asking,
      ready,
      retry?.open,
      revision,
      settles?.inboxId,
      elsewhere && [this.#row?.workId, !!this.#row?.holds],
      unnamed,
    ]);
    const moved = () =>
      settles?.inboxId !== this.#settles?.inboxId ||
      (exact && revision !== this.#row?.evidenceRevision);
    if (key === this.#quickKey) return;
    this.#quickKey = key;
    this.#quick.hidden = choices.length === 0 && !elsewhere && !unnamed;
    if (unnamed) {
      replaceWithFocus(this.#quick, h("p", "muted", UNNAMED_HOLDS));
      return;
    }
    if (elsewhere) {
      replaceWithFocus(this.#quick, ...this.#elsewhere());
      return;
    }
    const act = (text: string, style: string, work: () => void) => {
      const control = button(text, style);
      control.dataset.focus = text;
      control.disabled = !ready;
      control.addEventListener("click", work);
      return control;
    };
    const turn = (to: Choice | undefined) => {
      this.#asking = to;
      if (to) this.#overtaken = false;
      this.#paint();
    };
    if (!asking) {
      replaceWithFocus(
        this.#quick,
        ...choices.map((one) =>
          act(
            press(one.verb)?.open ?? openText(one, choices.length > 1),
            "button",
            () => {
              if (moved()) return;
              turn(one);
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
      h("p", "", question(asking)),
      h("label", "facet-field", "Reason", this.#quickReason),
      act(
        (this.#roundPress(asking.verb) ?? quick[asking.verb]).send,
        "button primary",
        () => {
          if (moved() || !same(this.#asking, asking)) return;
          const reason = this.#quickReason.value.trim() || NO_REASON;
          this.#asking = undefined;
          this.#ask(asking, reason, this.#settles ? "drive" : "attempt");
        },
      ),
      act("Cancel", "button subtle", () => {
        turn(undefined);
        this.#quick.querySelector("button")?.focus();
      }),
    );
  }

  /** A card's release that cannot be bound to its hold is settled in Work. */
  #elsewhere(): HTMLElement[] {
    const row = this.#row;
    if (!row) return [];
    return [
      ...(row.holds
        ? [h("p", "", "The hold this card shows is no longer in force.")]
        : []),
      link("Open in Work", relayHref("work", row.workId), "button subtle"),
    ];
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
            ? `${name}: Jig takes no changes while it recovers, and this one may or may not be recorded. Repeat it once Jig has recovered. It is never recorded twice.`
            : `${name}: Jig’s answer did not arrive, so it may or may not be recorded.`,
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
