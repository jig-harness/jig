// Scope: the two personal writes Relay makes from the browser (OP-VIEW-14):
// an answer to a parked question and the assignment that dispatches an issue.
// Each is prepared, confirmed by the person and checked again in full just
// before its one write. Nothing is retried, and a write with no answer is
// read back before another attempt.
import type {
  IssueDependencyRef,
  ViewerDecision,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type {
  Account,
  CredentialVault,
  ViewerIdentity,
} from "./credential-vault.ts";
import { isPhone, type PageAddress, transportFault } from "./device.ts";
import {
  GitHubError,
  type GitHubTarget,
  gitHubReason,
  sameLogin,
} from "./github.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { stable } from "./stable.ts";
import {
  answerable,
  answerComment,
  answerLines,
  earlierAnswer,
  issueNumber,
  lineFault,
  type Pick,
} from "./structured-answer.ts";
import { utcText } from "./wall-time.ts";

/** Comments this much older than the card are still read for an earlier answer. */
const ANSWER_MARGIN_MS = 24 * 60 * 60_000;

export class WriteRefusal extends Error {}

interface Prepared {
  /** The question's occurrence or the issue, for outcomes and the tab lock. */
  readonly subject: string;
  readonly account: Account;
  readonly target: string;
  /** Exactly what the person confirms and what is sent. */
  readonly write: string;
  readonly warning: string | undefined;
  readonly requests: number;
}
export interface PreparedAnswer extends Prepared {
  readonly kind: "answer";
  readonly item: ViewerInboxItem;
  readonly pick: Pick;
}
export interface PreparedDispatch extends Prepared {
  readonly kind: "dispatch";
  readonly row: ViewerRowUpdate;
}
export type PreparedWrite = PreparedAnswer | PreparedDispatch;

export type Outcome = { readonly attempt: PreparedWrite } & (
  | { readonly state: "sending" }
  | { readonly state: "unknown" }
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
}

const thisPage: PageConditions = {
  address: () => location,
  phone: isPhone,
  present: () => navigator.onLine && document.visibilityState === "visible",
  locks: globalThis.navigator?.locks,
};

type Place = { repo: string; number: number; id: string; pull: boolean };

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

function issuePlace(ref: IssueDependencyRef): Place | undefined {
  const number = issueNumber(ref);
  return number === undefined ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ref.namespace)
    ? undefined
    : { repo: ref.namespace, number, id: ref.issueId, pull: false };
}

function sameIssue(a: IssueDependencyRef, b: IssueDependencyRef): boolean {
  return (
    a.trackerInstanceId === b.trackerInstanceId &&
    a.namespace === b.namespace &&
    a.issueId === b.issueId
  );
}

/** The dependencies the committed view cannot show as done. */
function openDependencies(row: ViewerRowUpdate, state: LiveState): string[] {
  const rows = [...(state.view?.rows.values() ?? [])];
  return (row.blockedBy ?? [])
    .filter(
      (ref) =>
        !rows.some(
          ({ issueRef, workflowState }) =>
            workflowState === "done" &&
            issueRef !== undefined &&
            sameIssue(issueRef, ref),
        ),
    )
    .map(({ issueKey }) => issueKey);
}

function activeWork(row: ViewerRowUpdate): string | undefined {
  if (
    row.state === "stopped" ||
    row.driveState === "stopped" ||
    row.driveState === "held" ||
    row.blockerKinds?.some((kind) => kind === "stopped" || kind === "hold")
  )
    return "A stop or hold is active on this issue.";
  if (
    row.prNumber !== undefined ||
    row.driveState !== undefined ||
    row.linkedPulls?.some(({ state }) => state === "open")
  )
    return "Work on this issue has already started.";
  return row.workflowState === "queued" || row.workflowState === "backlogged"
    ? undefined
    : "This issue is not waiting to start.";
}

/** Why the Hub's evidence does not let this issue be dispatched. */
export function dispatchFault(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  const { issueRef } = row;
  if (!issueRef || issueRef.issueKey !== row.issueKey)
    return "This issue's identity is not verified.";
  if (!issuePlace(issueRef))
    return "Dispatch from the browser supports GitHub issues only.";
  if (row.blockedBy === undefined) return "Dependencies are unknown.";
  const open = openDependencies(row, state);
  if (open.length) return `Blocked by ${open.join(", ")}.`;
  if (row.blockerKinds?.includes("dependency-blocked"))
    return "A dependency still blocks this issue.";
  const active = activeWork(row);
  if (active) return active;
  if (row.assignee === undefined) return "Assignment is unknown.";
  return row.assignee === null
    ? undefined
    : `Already assigned to ${row.assignee}.`;
}

export class PersonalWrites {
  readonly vault: CredentialVault;
  readonly #viewer: LiveViewer;
  readonly #page: PageConditions;
  readonly #outcomes = new Map<string, Outcome>();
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
    if (outcome) this.#outcomes.set(subject, outcome);
    else this.#outcomes.delete(subject);
    for (const listener of this.#listeners) listener();
  }

  outcome(subject: string): Outcome | undefined {
    return this.#outcomes.get(subject);
  }

  /** The answers this page sent or may have sent, the latest first. */
  answers(): { item: ViewerInboxItem; outcome: Outcome }[] {
    return [...this.#outcomes.values()]
      .reverse()
      .flatMap((outcome) =>
        outcome.attempt.kind === "answer" && outcome.state !== "sending"
          ? [{ item: outcome.attempt.item, outcome }]
          : [],
      );
  }

  /** Outcomes outlast a reconnect, and end with the person or Hub they belong to. */
  bind(viewer: ViewerIdentity | undefined): void {
    const identity = viewer && `${viewer.instanceId}/${viewer.principalId}`;
    if (identity !== this.#identity) this.#outcomes.clear();
    this.#identity = identity;
    this.vault.bind(viewer);
  }

  answerSubject(item: ViewerInboxItem): string {
    return this.#subject("answer", item.occurrenceId ?? item.inboxId);
  }

  dispatchSubject(row: ViewerRowUpdate): string {
    return this.#subject("dispatch", row.workId);
  }

  #subject(kind: string, id: string): string {
    return `${this.#identity ?? ""}/${kind}/${id}`;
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
  ): Promise<PreparedAnswer> {
    const subject = this.answerSubject(item);
    const { decision, place } = this.#question(item, pick);
    const account = this.#account(place.repo);
    account.door.takeCount();
    await this.#currentQuestion(item, signal);
    await this.#actor(account);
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
    await this.#currentQuestion(item, signal, false);
    const at = utcText(this.#viewer.state.now);
    return {
      kind: "answer",
      subject,
      account,
      item,
      pick,
      target: `${place.repo} #${place.number}`,
      write: answerComment(decision, pick, account.login, at),
      warning:
        earlier === "different"
          ? "This replaces your earlier answer to the same question."
          : undefined,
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

  async #actor(account: Account): Promise<void> {
    await account.door.admit();
    const live = await account.door.account();
    if (live.id !== account.accountId || !sameLogin(live.login, account.login))
      refuse("The token now signs in as another account. Add it again.");
  }

  async #target(place: Place, account: Account): Promise<GitHubTarget> {
    const live = await (place.pull
      ? account.door.pull(place.repo, place.number)
      : account.door.issue(place.repo, place.number));
    if (
      !live.ids.includes(place.id) ||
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
  ): Promise<{ earlier: "none" | "same" | "different"; url?: string }> {
    const comments = await account.door.comments(
      place.repo,
      place.number,
      Math.max(0, item.createdAtMs - ANSWER_MARGIN_MS),
    );
    const mine = comments.filter(({ author }) =>
      sameLogin(author, account.login),
    );
    // The latest answer is the one a station counts.
    for (const { body, url } of mine.reverse()) {
      const earlier = earlierAnswer(body, decision, pick);
      if (earlier !== "none") return { earlier, url };
    }
    return { earlier: "none" };
  }

  async #checkDispatch(
    row: ViewerRowUpdate,
    signal: AbortSignal,
  ): Promise<PreparedDispatch> {
    const subject = this.dispatchSubject(row);
    const place = this.#eligible(row, row);
    const account = this.#account(place.repo);
    const to =
      account.dispatchTo ||
      refuse("Add who receives dispatched work to this token first.");
    account.door.takeCount();
    const { row: fresh } = await this.#viewer.show(row.workId, signal);
    this.#eligible(fresh, row);
    await this.#actor(account);
    const live = await this.#target(place, account);
    if (!live.open) refuse("This issue is closed.");
    if (live.assignees.length)
      refuse(`Already assigned to ${live.assignees.join(", ")}.`);
    if ((await account.door.openBlockers(place.repo, place.number)) > 0)
      refuse("GitHub lists an open dependency for this issue.");
    this.#eligible(this.#viewer.state.view?.rows.get(row.workId), row);
    return {
      kind: "dispatch",
      subject,
      account,
      row,
      target: `${place.repo} #${place.number}`,
      write: `Assign ${to}`,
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
      issuePlace(now.issueRef) ??
      refuse("Dispatch from the browser supports GitHub issues only.")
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
          await this.#confirmed(prepared, signal);
          await this.#write(prepared);
        } finally {
          if (this.#outcomes.get(prepared.subject)?.state === "sending")
            this.#record(prepared.subject, undefined);
        }
      }),
    );
  }

  async #confirmed(
    prepared: PreparedWrite,
    signal: AbortSignal,
  ): Promise<void> {
    const { account } = prepared;
    const again =
      prepared.kind === "answer"
        ? await this.#checkAnswer(prepared.item, prepared.pick, signal)
        : await this.#checkDispatch(prepared.row, signal);
    signal.throwIfAborted();
    if (
      again.account.revision !== account.revision ||
      again.target !== prepared.target ||
      again.warning !== prepared.warning ||
      (prepared.kind === "dispatch" && again.write !== prepared.write)
    )
      refuse("What you confirmed has changed. Review it again.");
  }

  async #write(prepared: PreparedWrite): Promise<void> {
    const { subject } = prepared;
    const place = this.#place(prepared);
    // Read once more: the credential may have locked while the target was read.
    const account = this.#account(place.repo);
    if (account.revision !== prepared.account.revision)
      refuse("What you confirmed has changed. Review it again.");
    const { door, dispatchTo } = account;
    let url: string | undefined;
    try {
      if (prepared.kind === "answer")
        url = await door.postComment(place.repo, place.number, prepared.write);
      else await door.assign(place.repo, place.number, dispatchTo);
    } catch (error) {
      if (error instanceof GitHubError && error.uncertain)
        this.#record(subject, { state: "unknown", attempt: prepared });
      throw error;
    }
    const requests = door.takeCount();
    const attempt = prepared;
    this.#record(subject, { state: "sent", attempt, url, requests });
  }

  #place(prepared: PreparedWrite): Place {
    const place =
      prepared.kind === "answer"
        ? prepared.item.decision && placeOf(prepared.item.decision)
        : prepared.row.issueRef && issuePlace(prepared.row.issueRef);
    return place ?? refuse("The destination could not be verified.");
  }

  /** Reads the target after a write with no answer, then settles its outcome. */
  async reconcile(subject: string): Promise<void> {
    const outcome = this.#outcomes.get(subject);
    if (outcome?.state !== "unknown") return;
    const { attempt } = outcome;
    await this.#guard(async () => {
      const place = this.#place(attempt);
      const account = this.#account(place.repo);
      if (!sameLogin(account.login, attempt.account.login))
        refuse(`Unlock the token of ${attempt.account.login} to check.`);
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
      else this.#record(subject, undefined);
    });
  }

  async #landed(
    attempt: PreparedWrite,
    place: Place,
    account: Account,
  ): Promise<{ url?: string } | undefined> {
    if (attempt.kind === "dispatch") {
      const { assignees } = await this.#target(place, account);
      return assignees.some((who) => sameLogin(who, attempt.account.dispatchTo))
        ? {}
        : undefined;
    }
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

  #requireSettled(subject: string): void {
    const state = this.#outcomes.get(subject)?.state;
    if (state === "sent") refuse("Already sent from this page.");
    if (state === "unknown")
      refuse("Check whether the earlier attempt was received first.");
    if (state === "sending") refuse("Already sending.");
  }

  /** One send per subject across this browser's tabs. */
  async #alone(subject: string, work: () => Promise<void>): Promise<void> {
    const { locks } = this.#page;
    if (!locks) return work();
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
  async #guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof WriteRefusal) throw error;
      throw new WriteRefusal(writeReason(error), { cause: error });
    }
  }
}

function writeReason(error: unknown): string {
  if (error instanceof GitHubError) {
    const reason = gitHubReason(error);
    return error.uncertain
      ? `${reason} The change may or may not have been made.`
      : `${reason} Nothing was sent.`;
  }
  if (error instanceof ViewerError)
    return diagnostic(
      error,
      "The Hub could not confirm this. Nothing was sent.",
    );
  if (error instanceof DOMException && error.name === "AbortError")
    return "Cancelled before sending.";
  reportError(error);
  return "Could not be completed.";
}
