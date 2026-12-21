// Scope: the two personal writes Relay makes from the browser (OP-VIEW-14):
// an answer to a parked question and the tracker change that dispatches an issue.
// Each is prepared, confirmed by the person and checked again in full just
// before its one write. Nothing is retried, and a write with no answer is
// read back before another attempt.
import type {
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type {
  Account,
  CredentialVault,
  StorageLike,
  ViewerIdentity,
} from "./credential-vault.ts";
import { isPhone, type PageAddress, transportFault } from "./device.ts";
import {
  activeWork,
  buildHostedPrepared,
  dispatchFault,
  dispatchPlace,
  executeHostedLabel,
  hostedConfirmationChanged,
  type HostedDispatchRecovery,
  hostedDispatchRecovery,
  hubDispatchIssue,
  LINEAR_LABEL_UNCONFIRMED,
  isPlace,
  isSender,
  issuePlace,
  type Place,
  readDispatchRecovery,
  refusalProvesUncommitted,
  restoredDispatchFields,
  restoredHostedFields,
  runHubDispatch,
  sameIssue,
  savedHostedDispatchRecovery,
  type Sender,
  writeReason,
} from "./direct-dispatch.ts";
import {
  CONFIRM_RESERVE,
  GitHubError,
  type GitHubTarget,
  sameLogin,
} from "./github.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { randomHex } from "./protocol.ts";
import { stable } from "./stable.ts";
import {
  readScopes,
  scopeItems,
  type ScopeStore,
  type StoredScope,
  withScope,
} from "./storage-scope.ts";
import {
  answerable,
  answerComment,
  answerLines,
  type Earlier,
  earlierAnswer,
  lineFault,
  type Pick,
} from "./structured-answer.ts";
import { utcText } from "./wall-time.ts";

export { dispatchFault, hubDispatchIssue };
export { hostedIssue } from "./direct-dispatch.ts";

/** Comments this much older than the question are still read, to warn about one. */
const ANSWER_MARGIN_MS = 24 * 60 * 60_000;
/** Saved uncertain attempts, so a reload reads them back before another send. */
const OUTCOMES_KEY = "jig-relay-outcomes";

export class WriteRefusal extends Error {}

interface RecoveryBase {
  readonly subject: string;
  readonly sender: Sender;
  readonly target: string;
  readonly place: Place;
}
interface AnswerRecovery extends RecoveryBase {
  readonly kind: "answer";
  readonly inboxId: string;
  readonly sinceMs: number;
  /** The hidden record up to the choice: its key, writer and time find it again. */
  readonly record: string;
}
type DispatchRecovery = HostedDispatchRecovery;
type Recovery = AnswerRecovery | DispatchRecovery;

interface Prepared {
  /** The question as it was asked or the issue, for outcomes and the tab lock. */
  readonly subject: string;
  readonly sender: Sender;
  readonly target: string;
  /** Exactly what the person confirms and what is sent. */
  readonly write: string;
  readonly warning: string | undefined;
  readonly requests: number;
  /** The saved recovery record when this page restored an uncertain attempt. */
  readonly recovery?: Recovery;
}
export interface PreparedAnswer extends Prepared {
  readonly kind: "answer";
  readonly item: ViewerInboxItem;
  readonly pick: Pick;
}
export interface PreparedDispatch extends Prepared {
  readonly kind: "dispatch";
  readonly row: ViewerRowUpdate;
  readonly place: Place;
  readonly hosted?: true;
  readonly idempotencyKey?: string;
}
export type PreparedWrite = PreparedAnswer | PreparedDispatch;

const RECORD_OPEN = "<!-- jig-send-answer\n";
const RECORD_CHOICE = ',"choice":';
const RECORD_MAX = 8_192;
const STORE: ScopeStore<Recovery> = { version: 2, readItem: readRecovery };

function isRecoveryBase(read: Record<string, unknown>): boolean {
  return (
    typeof read.subject === "string" &&
    typeof read.target === "string" &&
    isSender(read.sender) &&
    isPlace(read.place)
  );
}

function isAnswerRecovery(read: Record<string, unknown>): boolean {
  return (
    typeof read.inboxId === "string" &&
    typeof read.sinceMs === "number" &&
    typeof read.record === "string" &&
    read.record.startsWith(RECORD_OPEN) &&
    !read.record.includes(RECORD_CHOICE) &&
    read.record.length <= RECORD_MAX
  );
}

function readRecovery(value: unknown): Recovery | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const read = value as Record<string, unknown>;
  if (!isRecoveryBase(read)) return undefined;
  if (read.kind === "answer")
    return isAnswerRecovery(read)
      ? {
          kind: "answer",
          subject: read.subject as string,
          sender: read.sender as Sender,
          target: read.target as string,
          place: read.place as Place,
          inboxId: read.inboxId as string,
          sinceMs: read.sinceMs as number,
          record: read.record as string,
        }
      : undefined;
  return read.kind === "dispatch" ? readDispatchRecovery(read) : undefined;
}

function identityParts(identity: string): [string, string] | undefined {
  try {
    const value: unknown = JSON.parse(identity);
    return Array.isArray(value) &&
      typeof value[0] === "string" &&
      typeof value[1] === "string"
      ? [value[0], value[1]]
      : undefined;
  } catch (error) {
    void error;
    return undefined;
  }
}

function answerRecord(write: string): string | undefined {
  const start = write.indexOf(RECORD_OPEN);
  if (start < 0) return undefined;
  const end = write.indexOf(RECORD_CHOICE, start);
  return end < 0 ? undefined : write.slice(start, end);
}

function attemptPlace(attempt: PreparedWrite): Place | undefined {
  if (attempt.kind === "answer")
    return attempt.item.decision ? placeOf(attempt.item.decision) : undefined;
  return attempt.place;
}

function recoveryOf(attempt: PreparedWrite): Recovery | undefined {
  const place = attemptPlace(attempt);
  if (!place) return undefined;
  const base = {
    subject: attempt.subject,
    sender: attempt.sender,
    target: attempt.target,
    place,
  };
  if (attempt.kind === "dispatch") return { ...base, kind: "dispatch" };
  const record = answerRecord(attempt.write);
  return record === undefined
    ? undefined
    : {
        ...base,
        kind: "answer",
        inboxId: attempt.item.inboxId,
        sinceMs: Math.max(0, attempt.item.createdAtMs - ANSWER_MARGIN_MS),
        record,
      };
}

function restoredAttempt(recovery: Recovery): PreparedWrite {
  const base = {
    subject: recovery.subject,
    sender: recovery.sender,
    target: recovery.target,
    write: "",
    warning: undefined,
    requests: 0,
    recovery,
  };
  return recovery.kind === "answer"
    ? {
        ...base,
        kind: "answer",
        item: { inboxId: recovery.inboxId } as unknown as ViewerInboxItem,
        pick: { optionId: "", note: "" },
      }
    : { ...base, ...restoredDispatchFields(recovery) };
}

function savedRecovery(outcome: Outcome | undefined): Recovery | undefined {
  if (!outcome) return undefined;
  const { state, attempt } = outcome;
  if (
    state !== "unknown" &&
    state !== "writing" &&
    state !== "hub-unknown" &&
    state !== "unlabelled"
  )
    return undefined;
  if (attempt.kind === "dispatch" && attempt.hosted) {
    const recovery =
      attempt.recovery?.kind === "dispatch" ? attempt.recovery : undefined;
    return savedHostedDispatchRecovery(
      state,
      { ...attempt, recovery },
      {
        idempotencyKey:
          state === "hub-unknown" ? outcome.idempotencyKey : undefined,
        reason:
          state === "hub-unknown" || state === "unlabelled"
            ? outcome.reason
            : undefined,
        labelUncertain:
          state === "unlabelled" ? outcome.labelUncertain : undefined,
      },
    );
  }
  return attempt.recovery ?? recoveryOf(attempt);
}

function mergeSaved(
  scopes: readonly StoredScope<Recovery>[],
  parts: [string, string],
  touched: ReadonlySet<string>,
  outcomes: ReadonlyMap<string, Outcome>,
): readonly StoredScope<Recovery>[] {
  const items = new Map(
    scopeItems(scopes, parts[0], parts[1]).map((recovery) => [
      recovery.subject,
      recovery,
    ]),
  );
  for (const subject of touched) {
    const recovery = savedRecovery(outcomes.get(subject));
    if (recovery) items.set(subject, recovery);
    else items.delete(subject);
  }
  return withScope(scopes, parts[0], parts[1], [...items.values()]);
}

function answerItem(
  attempt: PreparedWrite,
  view: LiveState["view"],
): ViewerInboxItem | undefined {
  if (attempt.kind !== "answer") return undefined;
  if (attempt.recovery?.kind === "answer")
    return view?.inbox.get(attempt.recovery.inboxId);
  return attempt.item;
}

export type Outcome = { readonly attempt: PreparedWrite } & (
  | { readonly state: "sending" }
  | { readonly state: "writing" }
  | { readonly state: "unknown" }
  | {
      readonly state: "hub-unknown";
      readonly idempotencyKey: string;
      readonly reason: string;
    }
  | {
      readonly state: "unlabelled";
      readonly reason: string;
      readonly labelUncertain?: boolean;
    }
  | { readonly state: "refused"; readonly reason: string }
  | {
      readonly state: "sent";
      readonly url: string | undefined;
      readonly requests: number;
    }
);

export interface PageConditions {
  readonly address: () => PageAddress;
  readonly phone: () => boolean;
  readonly present: () => boolean;
  readonly locks: LockManager | undefined;
  readonly storage?: StorageLike | undefined;
}

function pageStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch (error) {
    void error;
    return undefined;
  }
}

const thisPage: PageConditions = {
  address: () => location,
  phone: isPhone,
  present: () => navigator.onLine && document.visibilityState === "visible",
  locks: globalThis.navigator?.locks,
  storage: pageStorage(),
};

const stopped = {
  state: "refused",
  reason: "Something changed before this was sent. Nothing was sent.",
} as const;

const earlierWarnings = {
  same: undefined,
  different: "This replaces your earlier answer to the same question.",
  before:
    "Your earlier answer came before this question was asked, so it does not count here.",
};

function refuse(reason: string): never {
  throw new WriteRefusal(reason);
}

function placeOf(decision: ViewerDecision): Place | undefined {
  const { destination } = decision;
  if (destination.kind === "pull")
    return {
      repo: destination.repoId,
      number: destination.prNumber,
      id: destination.pullId,
      pull: true,
    };
  return issuePlace(destination.issueRef);
}

/** The repository an answer is written to, which decides the account. */
export function answerRepo(decision: ViewerDecision): string | undefined {
  return placeOf(decision)?.repo;
}

export class PersonalWrites {
  readonly vault: CredentialVault;
  readonly #viewer: LiveViewer;
  readonly #page: PageConditions;
  readonly #outcomes = new Map<string, Outcome>();
  /** Sent dispatches the Hub has since shown as assigned or started. */
  readonly #taken = new Set<string>();
  /** Subjects this page changed since it last read the shared saved state. */
  readonly #touched = new Set<string>();
  readonly #listeners = new Set<() => void>();
  #identity: string | undefined;

  constructor(
    viewer: LiveViewer,
    vault: CredentialVault,
    page: PageConditions = thisPage,
  ) {
    this.#viewer = viewer;
    this.vault = vault;
    this.#page = page;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #record(subject: string, outcome: Outcome | undefined): void {
    this.#put(subject, outcome);
  }

  /** Updates one subject and reports whether the shared saved state took it. */
  #put(subject: string, outcome: Outcome | undefined): boolean {
    // A write that ends after the person or Hub changed is not theirs to see.
    if (!subject.startsWith(this.#subject(""))) return true;
    if (outcome) this.#outcomes.set(subject, outcome);
    else this.#outcomes.delete(subject);
    this.#touched.add(subject);
    const saved = this.#persist();
    for (const listener of this.#listeners) listener();
    return saved;
  }

  /**
   * Merges this page's changed subjects into the shared saved state,
   * keeping every other tab's and every other person's recoveries.
   */
  #persist(): boolean {
    if (this.#touched.size === 0) return true;
    const storage = this.#page.storage;
    const parts = this.#identity && identityParts(this.#identity);
    if (!storage || !parts) return false;
    try {
      const raw = storage.getItem(OUTCOMES_KEY);
      const scopes = raw === null ? [] : (readScopes(raw, STORE) ?? []);
      const next = mergeSaved(scopes, parts, this.#touched, this.#outcomes);
      const text = next.length ? JSON.stringify({ v: 2, scopes: next }) : null;
      if (text === null) storage.removeItem(OUTCOMES_KEY);
      else storage.setItem(OUTCOMES_KEY, text);
      // A browser may drop the change without an error.
      if (storage.getItem(OUTCOMES_KEY) !== text) return false;
      this.#touched.clear();
      return true;
    } catch (error) {
      void error;
      return false;
    }
  }

  #saved(): readonly Recovery[] {
    const storage = this.#page.storage;
    const parts = this.#identity && identityParts(this.#identity);
    if (!storage || !parts) return [];
    let raw: string | null;
    try {
      raw = storage.getItem(OUTCOMES_KEY);
    } catch (error) {
      void error;
      return [];
    }
    const scopes = raw === null ? undefined : readScopes(raw, STORE);
    return scopes ? scopeItems(scopes, parts[0], parts[1]) : [];
  }

  /** Takes over saved attempts that this page has no outcome of its own for. */
  #restore(subject?: string): void {
    for (const recovery of this.#saved()) {
      if (subject !== undefined && recovery.subject !== subject) continue;
      const state = this.#outcomes.get(recovery.subject)?.state;
      if (state !== undefined && state !== "refused") continue;
      const attempt = restoredAttempt(recovery);
      this.#outcomes.set(
        recovery.subject,
        recovery.kind === "dispatch" && recovery.hosted
          ? {
              attempt,
              ...restoredHostedFields(recovery.hosted, recovery.place.linear),
            }
          : { state: "unknown", attempt },
      );
    }
  }

  outcome(subject: string): Outcome | undefined {
    return this.#outcomes.get(subject);
  }

  /** The last answer this page sent or may have sent on each card, the latest first. */
  answers(): { item: ViewerInboxItem; outcome: Outcome }[] {
    const cards = new Map<
      string,
      { item: ViewerInboxItem; outcome: Outcome }
    >();
    for (const outcome of [...this.#outcomes.values()].reverse()) {
      const { attempt } = outcome;
      if (attempt.kind !== "answer" || !isSettled(outcome)) continue;
      const item = answerItem(attempt, this.#viewer.state.view);
      if (item && !cards.has(item.inboxId))
        cards.set(item.inboxId, { item, outcome });
    }
    return [...cards.values()];
  }

  /** Whether this page sent, or may have sent, an answer to `item` as it now reads. */
  answered(item: ViewerInboxItem): boolean {
    return isSettled(this.outcome(this.answerSubject(item)));
  }

  /** Clears an unknown outcome after the person checked GitHub themselves. */
  discard(subject: string): void {
    if (this.#outcomes.get(subject)?.state !== "unknown") return;
    this.#record(subject, undefined);
  }

  /** Outcomes outlast a reconnect and a reload, and end with their person or Hub. */
  bind(viewer: ViewerIdentity | undefined): void {
    const identity =
      viewer && JSON.stringify([viewer.instanceId, viewer.principalId]);
    if (identity !== this.#identity) {
      this.#outcomes.clear();
      this.#taken.clear();
      this.#touched.clear();
      this.#identity = identity;
      this.#restore();
    } else this.#identity = identity;
    this.vault.bind(viewer);
  }

  /** One asking of one framing: a question asked again or reworded is another. */
  answerSubject({ inboxId, occurrenceId, decision }: ViewerInboxItem): string {
    const framing = decision?.framingDigest ?? "";
    return this.#subject(`answer/${occurrenceId ?? inboxId}/${framing}`);
  }

  dispatchSubject(row: ViewerRowUpdate): string {
    return this.#subject(`dispatch/${row.workId}`);
  }

  /**
   * Forgets a sent dispatch once the Hub has shown the issue taken and then
   * waiting again. Before that, newer evidence may only predate the assignment.
   */
  lapse(): void {
    const rows = this.#viewer.state.view?.rows;
    for (const [subject, { state, attempt }] of this.#outcomes) {
      if (
        (state !== "sent" && state !== "unlabelled") ||
        attempt.kind !== "dispatch"
      )
        continue;
      const row = rows?.get(attempt.row.workId);
      if (!row) continue;
      if (row.assignee || activeWork(row)) this.#taken.add(subject);
      else if (this.#taken.delete(subject)) this.#record(subject, undefined);
    }
  }

  #subject(id: string): string {
    return `${this.#identity ?? ""}/${id}`;
  }

  /** Why nothing can be sent from this page now, before any target is read. */
  sessionFault(): string | undefined {
    const state = this.#viewer.state;
    const transport = transportFault(this.#page.address(), this.#page.phone());
    if (transport) return transport;
    if (state.phase !== "live" || !this.#page.present())
      return "Wait for a live connection to the Hub.";
    return state.authority?.principalKind === "human"
      ? undefined
      : "Only a person can send from here.";
  }

  #account(repo: string): Account {
    const fault = this.sessionFault();
    if (fault) refuse(fault);
    return (
      this.vault.accountFor(repo) ??
      refuse(`No unlocked token answers for ${repo}.`)
    );
  }

  async prepareAnswer(
    item: ViewerInboxItem,
    pick: Pick,
    signal: AbortSignal,
  ): Promise<PreparedAnswer> {
    return this.#guard(() => {
      this.#requireSettled(this.answerSubject(item));
      return this.#checkAnswer(item, pick, signal);
    });
  }

  async prepareDispatch(
    row: ViewerRowUpdate,
    signal: AbortSignal,
  ): Promise<PreparedDispatch> {
    return this.#guard(() => {
      this.#requireSettled(this.dispatchSubject(row));
      return this.#checkDispatch(row, signal);
    });
  }

  async #checkAnswer(
    item: ViewerInboxItem,
    pick: Pick,
    signal: AbortSignal,
    confirm = false,
  ): Promise<PreparedAnswer> {
    const subject = this.answerSubject(item);
    const { decision, place } = this.#question(item, pick);
    const account = this.#account(place.repo);
    account.door.takeCount();
    await this.#currentQuestion(item, signal);
    await this.#actor(account, confirm);
    await this.#answerTarget(decision, place, account);
    const { earlier } = await this.#earlier(
      item,
      decision,
      pick,
      place,
      account,
    );
    if (earlier === "same")
      refuse("You already sent this answer. Nothing was sent again.");
    await this.#currentQuestion(item, signal, confirm);
    const at = utcText(this.#viewer.state.now);
    return {
      kind: "answer",
      subject,
      sender: senderOf(account),
      item,
      pick,
      target: `${place.repo} #${place.number}`,
      write: answerComment(decision, pick, account.login, at),
      warning: earlier === "none" ? undefined : earlierWarnings[earlier],
      requests: account.door.takeCount(),
    };
  }

  #question(
    item: ViewerInboxItem,
    pick: Pick,
  ): { decision: ViewerDecision; place: Place } {
    const read = answerable(item);
    if ("fault" in read) return refuse(read.fault);
    const { decision } = read;
    const lines = answerLines(decision, pick);
    if (lines.length === 0) refuse("Choose an option first.");
    const fault = lines.map(lineFault).find(Boolean);
    if (fault) refuse(fault);
    const place =
      placeOf(decision) ??
      refuse("Answers from the browser support GitHub only.");
    return { decision, place };
  }

  /** The question must read the same in the live view and, when asked, in a fresh read. */
  async #currentQuestion(
    item: ViewerInboxItem,
    signal: AbortSignal,
    fresh = true,
  ): Promise<void> {
    const changed = "The question changed. Review it before answering.";
    const pinned = stable(item);
    if (fresh) {
      const now = await this.#viewer.inboxItem(
        item.inboxId,
        item.repoId,
        signal,
      );
      if (stable(now) !== pinned) refuse(changed);
    }
    const fault = this.sessionFault();
    if (fault) refuse(fault);
    const seen = this.#viewer.state.view?.inbox.get(item.inboxId);
    if (stable(seen) !== pinned) refuse(changed);
  }

  async #actor(account: Account, confirm = false): Promise<void> {
    await account.door.admit(
      confirm ? { fresh: true, reserve: CONFIRM_RESERVE } : undefined,
    );
    const live = await account.door.account();
    if (live.id !== account.accountId || !sameLogin(live.login, account.login))
      refuse("The token now signs in as another account. Add it again.");
  }

  async #target(place: Place, account: Account): Promise<GitHubTarget> {
    const live = await (place.pull
      ? account.door.pull(place.repo, place.number)
      : account.door.issue(
          place.repo,
          place.number,
          place.pickup?.repositoryId,
        ));
    if (
      (!place.pickup && !live.ids.includes(place.id)) ||
      live.number !== place.number ||
      live.repo.toLowerCase() !== place.repo.toLowerCase()
    )
      refuse("GitHub's item does not match the one the Hub verified.");
    return live;
  }

  async #answerTarget(
    decision: ViewerDecision,
    place: Place,
    account: Account,
  ): Promise<void> {
    const live = await this.#target(place, account);
    // A follow-up's question is about a merged pull request.
    if (!live.open && !decision.receiver.startsWith("followup@"))
      refuse("The item this question belongs to is closed.");
  }

  async #earlier(
    item: ViewerInboxItem,
    decision: ViewerDecision,
    pick: Pick,
    place: Place,
    account: Account,
  ): Promise<{ earlier: Earlier | "before"; url?: string }> {
    const comments = await account.door.comments(
      place.repo,
      place.number,
      Math.max(0, item.createdAtMs - ANSWER_MARGIN_MS),
    );
    const mine = comments
      .filter(({ author }) => sameLogin(author, account.login))
      .sort(
        (a, b) =>
          Number(a.writtenAt > b.writtenAt) - Number(a.writtenAt < b.writtenAt),
      );
    // GitHub writes a comment's time to the second, so compare on that
    // precision. A comment in the question's own second is treated as before
    // it, as a station reads only what was written strictly after the ask.
    const asked = `${utcText(item.createdAtMs).slice(0, 19)}Z`;
    for (const { body, url, writtenAt } of mine.reverse()) {
      const earlier = earlierAnswer(body, decision, pick);
      if (earlier === "none") continue;
      return writtenAt <= asked ? { earlier: "before" } : { earlier, url };
    }
    return { earlier: "none" };
  }

  async #checkHostedDispatch(
    row: ViewerRowUpdate,
    signal: AbortSignal,
    idempotencyKey = randomHex(16),
  ): Promise<PreparedDispatch> {
    const fault = this.sessionFault();
    if (fault) refuse(fault);
    const place = this.#eligible(row, row);
    const { row: fresh } = await this.#viewer.show(row.workId, signal);
    this.#eligible(fresh, row);
    this.#eligible(this.#viewer.state.view?.rows.get(row.workId), row);
    return buildHostedPrepared(
      row,
      place,
      this.dispatchSubject(row),
      idempotencyKey,
      place.linear ? undefined : this.vault.accountFor(place.repo),
    );
  }

  async #checkDispatch(
    row: ViewerRowUpdate,
    signal: AbortSignal,
    confirm = false,
  ): Promise<PreparedDispatch> {
    if (hubDispatchIssue(row)) return this.#checkHostedDispatch(row, signal);
    const subject = this.dispatchSubject(row);
    const place = this.#eligible(row, row);
    const account = this.#account(place.repo);
    const { pickup } = place;
    const to = pickup
      ? undefined
      : account.dispatchTo ||
        refuse("Add who receives dispatched work to this token first.");
    account.door.takeCount();
    const { row: fresh } = await this.#viewer.show(row.workId, signal);
    this.#eligible(fresh, row);
    await this.#actor(account, confirm);
    const live = await this.#target(place, account);
    if (!live.open) refuse("This issue is closed.");
    if (
      pickup &&
      (live.labels?.includes(pickup.label) || live.labels?.includes("jig:hold"))
    )
      refuse("GitHub already shows the pickup label or a hold.");
    if (!pickup && live.assignees.length)
      refuse(`Already assigned to ${live.assignees.join(", ")}.`);
    if (
      (await account.door.openBlockers(
        place.repo,
        place.number,
        pickup?.repositoryId,
      )) > 0
    )
      refuse("GitHub lists an open dependency for this issue.");
    this.#eligible(this.#viewer.state.view?.rows.get(row.workId), row);
    return {
      kind: "dispatch",
      subject,
      sender: senderOf(account),
      row,
      place,
      target: `${place.repo} #${place.number}`,
      write: pickup ? `Add label ${pickup.label}` : `Assign ${to}`,
      warning: undefined,
      requests: account.door.takeCount(),
    };
  }

  #eligible(now: ViewerRowUpdate | undefined, pinned: ViewerRowUpdate): Place {
    if (
      !now?.issueRef ||
      !pinned.issueRef ||
      now.repoId !== pinned.repoId ||
      !sameIssue(now.issueRef, pinned.issueRef) ||
      now.evidenceRevision !== pinned.evidenceRevision
    )
      return refuse("The issue changed. Review it before dispatching.");
    const fault = dispatchFault(now, this.#viewer.state);
    if (fault) refuse(fault);
    return (
      dispatchPlace(now, this.#viewer.state.authority?.githubPickupLabel) ??
      refuse(
        "Dispatch from the browser supports GitHub and bound Linear issues.",
      )
    );
  }

  /** Checks everything again, then makes the one confirmed write. */
  async send(prepared: PreparedWrite, signal: AbortSignal): Promise<void> {
    await this.#guard(() =>
      this.#alone(prepared.subject, async () => {
        this.#requireSettled(prepared.subject);
        this.#record(prepared.subject, {
          state: "sending",
          attempt: prepared,
        });
        try {
          if (prepared.kind === "dispatch" && prepared.hosted) {
            await this.#sendHosted(prepared, signal);
            return;
          }
          const checks = await this.#confirmed(prepared, signal);
          await this.#write(prepared, prepared.requests + checks);
        } finally {
          // Whoever confirmed it must learn that a stopped send did not happen.
          if (this.#outcomes.get(prepared.subject)?.state === "sending")
            this.#record(
              prepared.subject,
              signal.aborted ? { ...stopped, attempt: prepared } : undefined,
            );
        }
      }),
    );
  }

  /** Repeat an inconclusive Hub dispatch using the exact same idempotency key. */
  async retryHubDispatch(subject: string, signal: AbortSignal): Promise<void> {
    this.#restore(subject);
    const outcome = this.#outcomes.get(subject);
    if (outcome?.state !== "hub-unknown" || outcome.attempt.kind !== "dispatch")
      return;
    const prepared: PreparedDispatch = {
      ...outcome.attempt,
      idempotencyKey: outcome.idempotencyKey,
    };
    await this.#guard(() =>
      this.#alone(subject, async () => {
        await this.#dispatchOnHub(prepared, outcome.idempotencyKey, signal);
      }),
    );
  }

  /** Add the GitHub pickup label after a Hub dispatch that left it off. */
  async addPickupLabel(subject: string): Promise<void> {
    this.#restore(subject);
    const outcome = this.#outcomes.get(subject);
    if (
      outcome?.state !== "unlabelled" ||
      outcome.labelUncertain ||
      outcome.attempt.kind !== "dispatch"
    )
      return;
    const { attempt } = outcome;
    await this.#guard(() =>
      this.#alone(subject, async () => {
        await this.#labelAfterHubDispatch(attempt);
      }),
    );
  }

  async #sendHosted(
    prepared: PreparedDispatch,
    signal: AbortSignal,
  ): Promise<void> {
    const idempotencyKey = prepared.idempotencyKey ?? randomHex(16);
    const again = await this.#checkHostedDispatch(
      prepared.row,
      signal,
      idempotencyKey,
    );
    signal.throwIfAborted();
    if (hostedConfirmationChanged(prepared, again))
      refuse("What you confirmed has changed. Review it again.");
    await this.#dispatchOnHub(again, idempotencyKey, signal);
  }

  async #dispatchOnHub(
    prepared: PreparedDispatch,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { subject, row } = prepared;
    const prior = this.#outcomes.get(subject);
    const retrying = prior?.state === "hub-unknown";
    const pending: PreparedDispatch = {
      ...prepared,
      idempotencyKey,
      recovery: hostedDispatchRecovery(prepared, "pending", idempotencyKey),
    };
    if (!this.#put(subject, { state: "writing", attempt: pending })) {
      this.#put(subject, retrying ? prior : undefined);
      refuse(
        "This browser refused to keep the recovery record, so nothing was sent.",
      );
    }
    const step = await runHubDispatch(
      this.#viewer,
      row,
      idempotencyKey,
      signal,
    );
    if (!step.ok) {
      const definitive =
        step.refused && (!retrying || refusalProvesUncommitted(step.code));
      this.#record(
        subject,
        definitive
          ? { state: "refused", attempt: prepared, reason: step.reason }
          : {
              state: "hub-unknown",
              attempt: pending,
              idempotencyKey,
              reason: step.reason,
            },
      );
      refuse(step.reason);
    }
    if (pending.place.linear && !step.linearLabelConfirmed) {
      this.#record(subject, {
        state: "unlabelled",
        attempt: pending,
        reason: LINEAR_LABEL_UNCONFIRMED,
      });
      return;
    }
    await this.#labelAfterHubDispatch(pending);
  }

  async #labelAfterHubDispatch(prepared: PreparedDispatch): Promise<void> {
    const { subject, place } = prepared;
    await executeHostedLabel(prepared, {
      accountFor: (repo) => this.vault.accountFor(repo),
      verifyActor: (who) => this.#actor(who, true),
      verifyTarget: (who) => this.#target(place, who),
      saveWriting: (attempt) =>
        this.#put(subject, { state: "writing", attempt }),
      finish: (result) =>
        this.#record(
          subject,
          result.state === "sent" ? { ...result, url: undefined } : result,
        ),
    });
  }

  async #confirmed(
    prepared: PreparedWrite,
    signal: AbortSignal,
  ): Promise<number> {
    const again =
      prepared.kind === "answer"
        ? await this.#checkAnswer(prepared.item, prepared.pick, signal, true)
        : await this.#checkDispatch(prepared.row, signal, true);
    signal.throwIfAborted();
    if (
      again.target !== prepared.target ||
      again.warning !== prepared.warning ||
      (prepared.kind === "dispatch" && again.write !== prepared.write)
    )
      refuse("What you confirmed has changed. Review it again.");
    return again.requests;
  }

  async #write(prepared: PreparedWrite, checks: number): Promise<void> {
    const { subject } = prepared;
    const place = this.#place(prepared);
    // Read once more: the credential may have locked while the target was read.
    const account = this.#account(place.repo);
    if (account.revision !== prepared.sender.revision)
      refuse("What you confirmed has changed. Review it again.");
    const { door, dispatchTo } = account;
    // Save the attempt before the request leaves, so the next page reads it back.
    if (!this.#put(subject, { state: "writing", attempt: prepared })) {
      this.#put(subject, undefined);
      refuse(
        "This browser refused to keep the recovery record, so nothing was sent.",
      );
    }
    let url: string | undefined;
    try {
      if (prepared.kind === "answer")
        url = await door.postComment(place.repo, place.number, prepared.write);
      else if (place.pickup)
        await door.markForPickup(
          place.pickup.repositoryId,
          place.number,
          place.pickup.label,
        );
      else await door.assign(place.repo, place.number, dispatchTo);
    } catch (error) {
      // The panel may be gone by now, so the outcome itself keeps the reason.
      this.#record(subject, {
        attempt: prepared,
        ...(error instanceof GitHubError && error.uncertain
          ? { state: "unknown" }
          : { state: "refused", reason: writeReason(error) }),
      });
      throw error;
    }
    const requests = checks + door.takeCount();
    const attempt = prepared;
    this.#record(subject, { state: "sent", attempt, url, requests });
  }

  #place(prepared: PreparedWrite): Place {
    if (prepared.recovery) return prepared.recovery.place;
    return (
      attemptPlace(prepared) ?? refuse("The destination could not be verified.")
    );
  }

  /** Reads the target after a write with no answer, then settles its outcome. */
  async reconcile(subject: string): Promise<void> {
    const outcome = this.#outcomes.get(subject);
    if (
      outcome?.state !== "unknown" &&
      !(outcome?.state === "unlabelled" && outcome.labelUncertain)
    )
      return;
    const { attempt } = outcome;
    await this.#guard(async () => {
      const place = this.#place(attempt);
      const account = this.#account(place.repo);
      if (!sameLogin(account.login, attempt.sender.login))
        refuse(`Unlock the token of ${attempt.sender.login} to check.`);
      account.door.takeCount();
      const found = await this.#landed(attempt, place, account);
      const requests = account.door.takeCount();
      if (found)
        this.#record(subject, {
          state: "sent",
          attempt,
          url: found.url,
          requests,
        });
      // A write whose answer was lost may still be arriving, so one read that
      // does not show it is not proof that nothing was written.
      else
        refuse(
          "GitHub does not show it yet. It may still be on its way, so check again.",
        );
    }, "It is still unknown whether this was sent.");
  }

  async #landed(
    attempt: PreparedWrite,
    place: Place,
    account: Account,
  ): Promise<{ url?: string } | undefined> {
    if (attempt.kind === "dispatch") {
      const { assignees, labels } = await this.#target(place, account);
      const found = place.pickup
        ? labels?.includes(place.pickup.label)
        : assignees.some((who) => sameLogin(who, attempt.sender.dispatchTo));
      return found ? {} : undefined;
    }
    if (attempt.recovery?.kind === "answer")
      return await this.#landedSaved(attempt.recovery, place, account);
    const { item, pick } = attempt;
    const read = answerable(item);
    if ("fault" in read) return refuse(read.fault);
    const found = await this.#earlier(
      item,
      read.decision,
      pick,
      place,
      account,
    );
    return found.earlier === "same" ? found : undefined;
  }

  /** Reads back a restored attempt from its minimal saved recovery record. */
  async #landedSaved(
    recovery: AnswerRecovery,
    place: Place,
    account: Account,
  ): Promise<{ url?: string } | undefined> {
    const comments = await account.door.comments(
      place.repo,
      place.number,
      recovery.sinceMs,
    );
    const found = comments.find(
      ({ author, body }) =>
        sameLogin(author, account.login) &&
        body.replaceAll("\r", "").includes(recovery.record),
    );
    return found ? { url: found.url } : undefined;
  }

  #requireSettled(subject: string): void {
    // Another tab may have left this one uncertain since the page opened.
    this.#restore(subject);
    const state = this.#outcomes.get(subject)?.state;
    if (state === "sent") refuse("Already sent from this page.");
    if (state === "unknown")
      refuse("Check whether the earlier attempt was received first.");
    if (state === "hub-unknown")
      refuse("Repeat or check the earlier Hub dispatch first.");
    if (state === "unlabelled")
      refuse("Already dispatched by the Hub. Check the pickup label status.");
    if (state === "sending" || state === "writing") refuse("Already sending.");
    if (state === "refused") this.#record(subject, undefined);
  }

  /** One send per subject across this browser's tabs. */
  async #alone(subject: string, work: () => Promise<void>): Promise<void> {
    const { locks } = this.#page;
    if (!locks)
      return refuse(
        "This browser cannot keep two tabs from sending the same thing. Nothing was sent.",
      );
    await locks.request(
      `jig-relay-send/${subject}`,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) refuse("Another tab is sending this one.");
        await work();
      },
    );
  }

  /** Every failure as a reason a person can read, holding no reply or credential. */
  async #guard<T>(
    work: () => Promise<T>,
    meaning = "Nothing was sent.",
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof WriteRefusal) throw error;
      throw new WriteRefusal(writeReason(error, meaning), { cause: error });
    }
  }
}

function senderOf({ login, dispatchTo, revision }: Account): Sender {
  return { login, dispatchTo, revision };
}

function isSettled(outcome: Outcome | undefined): boolean {
  return (
    outcome?.state === "sent" ||
    outcome?.state === "unknown" ||
    outcome?.state === "hub-unknown" ||
    outcome?.state === "unlabelled"
  );
}
