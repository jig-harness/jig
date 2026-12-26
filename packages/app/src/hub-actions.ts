// Scope: the changes a person asks the Hub for (OP-VIEW-09 to OP-VIEW-13).
// One intent keeps one idempotency key until its answer is known, so a lost
// reply is repeated rather than requested twice. A recorded request is not a
// completed one: its outcome is read back with `request.show`.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { button, choice, h, link, replaceWithFocus, words } from "./dom.ts";
import { HoldChoice, UNNAMED_HOLDS } from "./hold-choice.ts";
import {
  askText,
  blocked,
  type Choice,
  isRestOpen,
  isShown,
  isSpent,
  labels,
  NO_ATTEMPT,
  NO_REASON,
  notes,
  OTHER_ATTEMPT,
  OTHER_COMMIT,
  openText,
  outcomes,
  quick,
  quickChoices,
  reasonUse,
  refusedText,
  releasesOf,
  REST_PRESS,
  RETRY_PRESS,
  running,
  sameChoice,
  type StopScope,
  scopes,
  type Verb,
} from "./hub-action-words.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { OneTask } from "./one-task.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";
import {
  canRowReflectIntent,
  pruneStaleRoundKeys,
  ROUND_PRESSES,
  type RoundCardPresentation,
  type RoundRequestState,
  type RoundWorkRowState,
  roundCardState,
  roundIntentKey,
  toRoundRequestState,
} from "./round-card.ts";
import { relayHref } from "./routes.ts";

/** Whether the Hub takes a request on work of this repository: from who may
 * read and operate it there. A Hub names the repositories to act in only when
 * they are not all that the person reads. */
export const mayOperate = ({ authority }: LiveState, repoId: string): boolean =>
  authority?.capabilities.includes("work.operate") === true &&
  authority.capabilities.includes("work.read") &&
  (authority.operateRepositories?.includes(repoId) ?? true);

/** What settles an Inbox item: one request, or for a pull request whose rounds
 * stopped, one more round or a stop. */
export type Settles =
  | { readonly verb: "retry"; readonly inboxId: string }
  | {
      readonly verb: "release";
      readonly inboxId: string;
      /** The hold a refused item stands for: a release lifts this one alone. */
      readonly holdId?: string;
    }
  | {
      readonly verb: "round";
      readonly inboxId: string;
      readonly item: ViewerInboxItem;
      /** The occurrence of a stopped-repair item that a request belongs to. */
      readonly occurrence: string;
      /** What a request for one more round names, while one could start. */
      readonly oneMore?: string;
      readonly workRow: RoundWorkRowState;
    };

export type RecordedTarget = {
  readonly inboxId: string;
  readonly occurrence: string;
};

interface Intent {
  readonly key: string;
  readonly workId: string;
  readonly verb: Verb;
  /** The one hold or stop that a release names. */
  readonly holdId?: string;
  /** What the pressed button of a stopped pull request's card said. */
  readonly round?: string;
  /** The Inbox ID of a stopped-repair item (for occurrence-scoped pruning). */
  readonly inboxId?: string;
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
  /** In-flight network call for this occurrence-scoped round intent. */
  inFlight?: boolean;
  /** Error message belonging strictly to this occurrence-scoped round intent. */
  error?: string | undefined;
}

/** What settles the item: a release only while its own hold is in force, and
 * stopped-repair buttons directly from `roundCardState`. */
const settling = (
  settles: Settles,
  row: ViewerRowUpdate | undefined,
  round?: RoundCardPresentation,
): readonly Choice[] => {
  if (settles.verb === "retry") return [{ verb: "retry" }];
  if (settles.verb === "round") {
    if (!round?.showQuick) return [];
    return [
      ...(round.buttons.includes("One more round") && settles.oneMore
        ? [{ verb: "retry", oneMore: settles.oneMore } as const]
        : []),
      ...(round.buttons.includes("Stop here")
        ? [{ verb: "stop" } as const]
        : []),
    ];
  }
  return row
    ? releasesOf(row).filter(({ hold }) => hold?.holdId === settles.holdId)
    : [];
};

/** `round` is what the button of a stopped pull request's card said;
 * `target` binds a stopped-repair receipt strictly to its sent occurrence. */
type Recorded = (
  workId: string,
  verb: Verb,
  round?: string,
  target?: RecordedTarget,
) => void;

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
  readonly #roundControllers = new Set<AbortController>();
  readonly #roundErrors = new Map<string, string>();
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
  #statusKey = "";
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

  /** Apply scope resets and prune stale occurrence-scoped round intents. */
  sync(state: LiveState): void {
    if (state.scopeEpoch !== this.#epoch) {
      this.#epoch = state.scopeEpoch;
      this.#abortRoundTasks();
      this.#intents.clear();
      this.#roundErrors.clear();
    }
    this.#pruneRoundIntents(state);
  }

  update(
    state: LiveState,
    row: ViewerRowUpdate | undefined,
    settles?: Settles,
  ): void {
    this.sync(state);
    this.#turnTo(row, settles);
    this.#refreshConfirmation(row, settles);
    this.#row = row;
    this.#settles = settles;
    this.#human = state.authority?.principalKind === "human";
    this.#describe();
    const asked = row && this.#intent;
    if (asked && canRowReflectIntent(asked.state) && isShown(asked, row)) {
      if (asked.round) asked.state = "applied";
      else this.#intents.delete(asked.key);
    }
    this.#more.hidden = settles !== undefined;
    if (settles?.verb !== "round") {
      this.root.hidden = !row || !mayOperate(state, row.repoId);
    }
    const recorded = this.#intent?.state === "recorded";
    if (
      recorded &&
      !this.#unanswered &&
      state.phase === "live" &&
      !state.pause &&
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
      this.#task.stop();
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
    const nextOneMore = settles?.verb === "round" ? settles.oneMore : undefined;
    const pushed = !!asked && !!nextOneMore && asked !== nextOneMore;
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
    if (this.#settles?.verb === "round") return Boolean(this.#intent?.inFlight);
    return this.#task.busy;
  }

  /** Tracked request for `inboxId` at `occurrence`, if one stands on this card. */
  roundRequestFor(
    inboxId: string,
    occurrence: string,
  ):
    | { readonly occurrence: string; readonly state: RoundRequestState }
    | undefined {
    const intent = this.#intents.get(roundIntentKey(inboxId, occurrence));
    if (!intent?.occurrence) return undefined;
    return {
      occurrence: intent.occurrence,
      state: toRoundRequestState(intent.state),
    };
  }

  /** Whether the Hub can answer `request.show` for `Check outcome`. */
  canCheckOutcome(state: LiveState): boolean {
    return !this.#noOutcomes && state.view?.listed === undefined;
  }

  /** Drop stopped-repair intents and errors once their item leaves the Inbox
   * or moves to a newer occurrence (after any in-flight write finishes). */
  #pruneRoundIntents(state: LiveState): void {
    const inbox = state.view?.inbox;
    if (!inbox || state.kept) return;
    pruneStaleRoundKeys(
      this.#intents,
      inbox,
      (intent) => intent.occurrence === undefined || Boolean(intent.inFlight),
    );
    pruneStaleRoundKeys(this.#roundErrors, inbox);
  }

  #abortRoundTasks(): void {
    for (const controller of this.#roundControllers) controller.abort();
    this.#roundControllers.clear();
  }

  dispose(): void {
    this.#task.stop();
    this.#abortRoundTasks();
  }

  get #intent(): Intent | undefined {
    if (this.#settles?.verb === "round") {
      return this.#intents.get(
        roundIntentKey(this.#settles.inboxId, this.#settles.occurrence),
      );
    }
    return (
      this.#row && this.#intents.get(this.#settles?.inboxId ?? this.#row.workId)
    );
  }

  #roundError(): string | undefined {
    if (this.#settles?.verb !== "round") return undefined;
    return this.#roundErrors.get(
      roundIntentKey(this.#settles.inboxId, this.#settles.occurrence),
    );
  }

  #roundState(state = this.#viewer.state): RoundCardPresentation | undefined {
    const settles = this.#settles;
    if (settles?.verb !== "round") return undefined;
    const intent = this.#intents.get(
      roundIntentKey(settles.inboxId, settles.occurrence),
    );
    return roundCardState({
      item: settles.item,
      itemOccurrence: settles.occurrence,
      requestOccurrence: intent?.occurrence,
      requestState: toRoundRequestState(intent?.state),
      workRow: this.#row ? "there" : settles.workRow,
      mayOperate:
        mayOperate(state, settles.item.repoId) &&
        state.authority?.principalKind === "human",
      hubPaused: Boolean(state.pause),
      live: state.phase === "live",
      canCheckOutcome: this.canCheckOutcome(state),
      kept: Boolean(state.kept),
      over: false,
    });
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
    const settles = this.#settles;
    const isRound = settles?.verb === "round";
    if (!row || (isRound ? Boolean(this.#intent?.inFlight) : this.#task.busy))
      return;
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
    const key = isRound
      ? roundIntentKey(settles.inboxId, settles.occurrence)
      : (settles?.inboxId ?? workId);
    const round = this.#roundPress(verb)?.open;
    const intent: Intent = {
      key,
      workId,
      verb,
      ...(round ? { round } : {}),
      ...(isRound
        ? { inboxId: settles.inboxId, occurrence: settles.occurrence }
        : {}),
      ...named,
      send,
      state: "sending",
    };
    this.#intents.set(key, intent);
    this.#submitIntent(intent);
  }

  #submitIntent(intent: Intent): void {
    const isRound = intent.occurrence !== undefined;
    if (isRound && intent.inFlight) return;
    const first = intent.state !== "unknown";
    intent.state = "sending";
    if (isRound) this.#roundErrors.delete(intent.key);
    else this.#asked = intent.verb;
    this.#runIntentTask(intent, async (signal) => {
      try {
        const reply = await intent.send(signal);
        if (!signal.aborted) this.#onIntentReply(intent, reply);
      } catch (error) {
        if (!signal.aborted) this.#onIntentError(intent, error, first);
      }
    });
  }

  #onIntentReply(
    intent: Intent,
    reply: { readonly requestId: string; readonly state: string },
  ): void {
    intent.requestId = reply.requestId;
    intent.state = reply.state;
    const target =
      intent.inboxId && intent.occurrence
        ? { inboxId: intent.inboxId, occurrence: intent.occurrence }
        : undefined;
    this.#recorded?.(intent.workId, intent.verb, intent.round, target);
    const matches =
      intent.occurrence === undefined ||
      (this.#settles?.verb === "round" &&
        this.#settles.occurrence === intent.occurrence);
    if (!matches) return;
    this.#reason.value = "";
    this.#quickReason.value = "";
    if (
      this.#row?.workId === intent.workId &&
      canRowReflectIntent(intent.state) &&
      isShown(intent, this.#row)
    ) {
      if (intent.round) intent.state = "applied";
      else this.#intents.delete(intent.key);
    }
  }

  #onIntentError(intent: Intent, error: unknown, first: boolean): void {
    const isRound = intent.occurrence !== undefined;
    // A refused first request recorded nothing; stale repeat never recorded either.
    if (
      error instanceof ViewerRefusal &&
      (first || error.code === "stale-revision")
    ) {
      this.#intents.delete(intent.key);
      if (isRound)
        this.#roundErrors.set(intent.key, refusedText(error, intent.verb));
    } else {
      intent.state = "unknown";
      intent.paused =
        error instanceof ViewerError && error.code === "recovery-paused";
      if (isRound)
        intent.error = diagnostic(error, "Jig did not confirm this.");
    }
    if (!isRound) throw error;
  }

  #runIntentTask(
    intent: Intent,
    work: (signal: AbortSignal) => Promise<void>,
  ): void {
    if (intent.occurrence === undefined) {
      this.#task.run(work);
      return;
    }
    const controller = new AbortController();
    this.#roundControllers.add(controller);
    intent.inFlight = true;
    intent.error = undefined;
    this.#paint();
    void work(controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          intent.error = diagnostic(error, "Jig did not confirm this.");
      })
      .finally(() => {
        this.#roundControllers.delete(controller);
        intent.inFlight = false;
        const current =
          this.#settles?.verb === "round" &&
          this.#settles.occurrence === intent.occurrence;
        if (!current) this.#pruneRoundIntents(this.#viewer.state);
        this.#paint();
      });
  }

  #follow(): void {
    const intent = this.#intent;
    const { requestId } = intent ?? {};
    if (
      !intent ||
      !requestId ||
      (intent.occurrence !== undefined && intent.inFlight)
    )
      return;
    this.#runIntentTask(intent, async (signal) => {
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
    const round = this.#roundState();
    const live = this.#viewer.state.phase === "live";
    const intent = this.#intent;
    const busy = round ? Boolean(intent?.inFlight) : this.#task.busy;
    const message = round
      ? (intent?.error ?? this.#roundError())
      : this.#task.message;
    const waiting = intent?.state === "sending" || intent?.state === "unknown";
    this.#submit.disabled =
      !live || busy || waiting || this.#unnamed !== undefined;
    const early = !this.#settles && this.#earlyRetry(this.#row?.workId);
    if (round) this.root.hidden = this.#isRoundHidden(round, message);
    this.#syncQuick((live || early) && !busy && !waiting, early, round);
    const statusKey = this.#paintStatus(live, busy, message, intent, round);
    const painted = JSON.stringify([
      statusKey,
      this.#quickKey,
      this.root.hidden,
      round,
    ]);
    if (painted === this.#painted) return;
    this.#painted = painted;
    this.#onPaint();
  }

  #isRoundHidden(
    round: RoundCardPresentation,
    message: string | undefined,
  ): boolean {
    return (
      !round.showQuick && !round.requestMatches && !this.#overtaken && !message
    );
  }

  #paintStatus(
    live: boolean,
    busy: boolean,
    message: string | undefined,
    intent: Intent | undefined,
    round: RoundCardPresentation | undefined,
  ): string {
    const overtaken = this.#overtaken;
    const statusKey = JSON.stringify([
      live,
      busy,
      message,
      intent
        ? [
            intent.key,
            intent.verb,
            intent.state,
            intent.paused,
            intent.requestId,
          ]
        : undefined,
      overtaken,
      round?.buttons,
    ]);
    if (statusKey === this.#statusKey) return statusKey;
    this.#statusKey = statusKey;
    const content: HTMLElement[] = [];
    if (message) content.push(h("p", "form-error", message));
    if (overtaken) content.push(h("p", "", OTHER_COMMIT));
    if (intent)
      content.push(...this.#describeIntent(intent, live, busy, round));
    replaceWithFocus(this.#status, ...content);
    return statusKey;
  }

  /** Work shows that something holds it, on a Hub that does not say what. */
  get #namesNoHold(): boolean {
    const row = this.#row;
    return !this.#settles && !!row && blocked(row) && !row.holds;
  }

  #choices(early: boolean, round?: RoundCardPresentation): readonly Choice[] {
    if (this.#settles) return settling(this.#settles, this.#row, round);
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

  #syncQuick(
    ready: boolean,
    early: boolean,
    round?: RoundCardPresentation,
  ): void {
    if (round && !round.showQuick) {
      if (this.#quickKey === "round-suppressed") return;
      this.#quickKey = "round-suppressed";
      this.#quick.hidden = true;
      replaceWithFocus(this.#quick);
      return;
    }
    this.#paintQuick(round ? true : ready, early, round);
  }

  /** The buttons, or the question one of them asks before it sends. */
  #paintQuick(
    ready: boolean,
    early = false,
    round?: RoundCardPresentation,
  ): void {
    const settles = this.#settles;
    const choices = this.#choices(early, round);
    const row = this.#row;
    const retry = this.#retryPress();
    const press = (verb: Verb) =>
      this.#roundPress(verb) ?? (verb === "retry" ? retry : undefined);
    const question = (choice: Choice): string =>
      press(choice.verb)?.ask ?? (row ? askText(choice, row) : "");
    // A question about a hold or a commit that is gone is not asked about
    // another.
    this.#asking = choices.find((one) => sameChoice(one, this.#asking));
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
          if (moved() || !sameChoice(this.#asking, asking)) return;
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

  #describeIntent(
    intent: Intent,
    live: boolean,
    busy: boolean,
    round?: RoundCardPresentation,
  ): HTMLElement[] {
    const name = words(intent.verb);
    const act = (text: string, work: () => void) => {
      const control = button(text);
      control.dataset.focus = text;
      control.disabled = !live || busy;
      control.addEventListener("click", work);
      return control;
    };
    if (intent.state === "sending") return [h("p", "", `${name}: sending…`)];
    if (intent.state === "unknown")
      return this.#describeUnknown(intent, name, act, round);
    const blocks = intent.verb === "hold" || intent.verb === "stop";
    const outcome =
      blocks && intent.state === "recorded"
        ? `recorded. It blocks new work. ${running}`
        : (outcomes[intent.state] ?? words(intent.state));
    const showCheck = round
      ? round.buttons.includes("Check outcome")
      : intent.state === "recorded" && !this.#unanswered;
    return [
      h("p", "", `${name}: ${outcome}`),
      ...(showCheck ? [act("Check outcome", () => this.#follow())] : []),
    ];
  }

  #describeUnknown(
    intent: Intent,
    name: string,
    act: (text: string, work: () => void) => HTMLElement,
    round: RoundCardPresentation | undefined,
  ): HTMLElement[] {
    const showRepeat = round
      ? round.buttons.includes("Repeat the same request")
      : true;
    const text = intent.paused
      ? `${name}: Jig takes no changes while it recovers, and this one may or may not be recorded. Repeat it once Jig has recovered. It is never recorded twice.`
      : `${name}: Jig’s answer did not arrive, so it may or may not be recorded.`;
    return [
      h("p", "", text),
      ...(showRepeat
        ? [act("Repeat the same request", () => this.#submitIntent(intent))]
        : []),
    ];
  }
}
