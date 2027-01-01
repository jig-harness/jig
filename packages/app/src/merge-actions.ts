// The selected Merge pane uses the Hub's controls and comparison. A browser
// receipt only proves the wish was recorded. GitHub settlement comes from show.
import type { MergeControl, MergeWishRequest } from "@jig/protocol/contract";
import { h, link, replaceWithFocus, sourceLink } from "./dom.ts";
import { namedHolds, UNNAMED_HOLDS } from "./hold-choice.ts";
import { mayOperate } from "./hub-actions.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { mergeBranchQueue } from "./merge-branch-queue.ts";
import {
  type Confirmation,
  confirmation,
  confirmedWish,
  evidence,
  occurrenceOf,
  sameConfirmation,
} from "./merge-confirmation.ts";
import type { MergesAsked } from "./merges-asked.ts";
import {
  clearPendingMerge,
  keepPendingMerge,
  MergeStorageError,
  pendingMerge,
} from "./merge-pending.ts";
import {
  changedConfirmation,
  ends,
  failingNow,
  nextActor,
  hostWaitText,
  refusalText,
  stages,
  unavailable,
  waitDetails,
  waits,
} from "./merge-words.ts";
import { randomHex, ViewerError, ViewerRefusal } from "./protocol.ts";
import { ciOf } from "./record-presentation.ts";
import { repoName } from "./repo.ts";
import { relayHref } from "./routes.ts";
import { deviceNow, utcText } from "./wall-time.ts";

const wishDeadline = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});

interface Target {
  readonly workId: string;
  readonly prNumber: number;
  readonly repoId: string;
  readonly url?: string | null;
  readonly unanswered?: string | undefined;
  /** The page that stays open while this is merged, if not Merge. */
  readonly at?: string;
  /** The address of another pull request, if that is not in Merge. */
  readonly pullAt?: (workId: string) => string;
  /** Where a ready one is merged, if not here: a link to it stands in place of
   * the Merge button. */
  readonly mergedAt?: string;
  /** The Inbox item a card shows: only its commit is merged there, on the
   * evidence it stands for. */
  readonly occurrenceId?: string;
}

/** Why a card's Merge button does not come. */
export type Withheld = "facts" | "stated";

type Send = (signal: AbortSignal) => Promise<unknown>;
type Wish = MergeWishRequest["payload"];

function targetKey(target: Target | undefined) {
  return (
    target &&
    JSON.stringify([
      target.workId,
      target.repoId,
      target.prNumber,
      target.occurrenceId,
      target.mergedAt,
    ])
  );
}

export function status(item: MergeControl, reason?: string): [string, string] {
  const { wish, button } = item;
  if (
    wish?.stage === "ended" &&
    wish.endReason &&
    (wish.mode === "when-ready" || wish.endReason !== "withdrawn")
  )
    return [
      wish.mode === "when-ready" ? "Switch ended" : "Not merged",
      [
        `Nothing merged. ${ends[wish.endReason]}`,
        ...(wish.endReason === "check-failed" ? failingNow(item) : []),
      ].join(" "),
    ];
  const active = wish && activeStatus(wish, item);
  if (active) return active;
  if (item.unavailable)
    return [
      unavailableHeading(item.unavailable),
      [unavailable[item.unavailable], ...waitDetails(item)].join(" "),
    ];
  return button === "merge"
    ? ["Ready", `${ciOf(reason)} and review passed.`]
    : ["Waiting", waiting(item)];
}

function activeStatus(
  wish: NonNullable<MergeControl["wish"]>,
  item: MergeControl,
): [string, string] | undefined {
  if (wish.stage === "ended") return undefined;
  const { waitsFor } = item;
  const standing = wish.mode === "when-ready";
  // The Hub drops a host's reason at each reservation, so a sending wish
  // with one has a reservation that ran out: it waits again.
  const held = !waitsFor.length && wish.waitReason;
  const by = standing
    ? `Switched on by ${wish.askedBy} until ${wishDeadline.format(wish.endsAtMs)}.`
    : `Requested by ${wish.askedBy}.`;
  switch (wish.stage) {
    case "merged":
      return wish.mergeCommitSha
        ? [
            "Merged",
            `GitHub confirmed ${wish.mergeCommitSha.slice(0, 7)}. ${by}`,
          ]
        : ["Checking GitHub", "Waiting for GitHub to confirm the merge."];
    case "verifying":
      return [
        stages.verifying,
        "The merge may have been sent. Checking GitHub.",
      ];
    case "needs-person":
      return [
        stages["needs-person"],
        "GitHub’s answer does not match this request. A person must check it on GitHub.",
      ];
    case "sending":
      if (held) return ["Held up", `${by} ${hostWaitText(held)}`];
      return [
        stages.sending,
        `${by} ${wish.headSha.slice(0, 7)} is about to be sent.`,
      ];
    case "checking":
      return [stages.checking, `${by} An agent is checking this commit.`];
    case "waiting":
      // The Hub's own waits come first: until they clear, no host is asked.
      return held
        ? ["Held up", `${by} ${hostWaitText(held)}`]
        : [
            standing ? "Auto-merge on" : stages.waiting,
            `${by} ${waiting(item)}`,
          ];
  }
}

function unavailableHeading(reason: NonNullable<MergeControl["unavailable"]>) {
  if (reason === "held") return "On hold";
  if (reason === "pull-closed") return "Closed";
  if (reason === "no-merge-identity") return "Merge on GitHub";
  if (reason === "failed-check") return "Problems found";
  if (
    ["protected-paths", "needs-computer", "too-many-protected-paths"].includes(
      reason,
    )
  )
    return "Protected files";
  return "Waiting";
}

function waiting(item: MergeControl): string {
  const reasons = item.waitsFor;
  return reasons.length
    ? [
        `Waiting for ${reasons.map((reason) => waits[reason]).join(", ")}.`,
        ...waitDetails(item),
      ].join(" ")
    : "Waiting for the previous merge.";
}

function action(label: string, run: () => void): HTMLButtonElement {
  const button = h("button", "button subtle", label);
  button.type = "button";
  button.dataset.focus = label;
  button.addEventListener("click", run);
  return button;
}

/** The one control that asks for a merge, on the page and in the dialog. */
function mergeAction(run: () => void): HTMLButtonElement {
  const button = action("Merge", run);
  button.className = "button primary";
  button.prepend(icon("merge", 17));
  return button;
}

function code(error: unknown): string {
  return error instanceof ViewerError ? error.code : "invalid-request";
}

const paintCopy = (note: string, msg: string, keep: boolean) =>
  (note && keep ? [note, msg] : [note || msg]).map((t) => h("p", "", t));
export class MergeActions {
  readonly root = h("div", "merge-standing");
  readonly dialog = h("dialog", "merge-confirmation");
  readonly #viewer: LiveViewer;
  #state: LiveState;
  #target: Target | undefined;
  #item: MergeControl | undefined;
  #scope = new AbortController();
  #reading = false;
  #refreshAgain = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #note = "";
  #sending = false;
  #retry: Send | undefined;
  #confirmed: Confirmation | undefined;
  #version = -1;
  #stamp = "";
  #paintKey = "";
  #wasReadable = false;

  readonly #recorded: ((workId: string) => void) | undefined;
  readonly #painted: (() => void) | undefined;
  readonly #asked: MergesAsked | undefined;

  /** `recorded` hears of each merge request the Hub has recorded, `painted`
   * of each change of what stands here, and `asked` keeps each merge that the
   * Hub has recorded, also once another pull request stands here. */
  constructor(
    viewer: LiveViewer,
    recorded?: (workId: string) => void,
    painted?: () => void,
    asked?: MergesAsked,
  ) {
    this.#asked = asked;
    this.#recorded = recorded;
    this.#painted = painted;
    this.#viewer = viewer;
    this.#state = viewer.state;
    this.root.setAttribute("aria-live", "polite");
    // Keeps the focus here when the control that had it goes.
    this.root.tabIndex = -1;
    this.dialog.setAttribute("aria-label", "Confirm merge");
    this.dialog.addEventListener("close", () => {
      if (this.dialog.open) return;
      this.#confirmed = undefined;
      this.root.querySelector<HTMLElement>("[data-merge-status]")?.focus();
    });
  }

  update(state: LiveState, target: Target | undefined): void {
    const changed =
      targetKey(target) !== targetKey(this.#target) ||
      state.scopeEpoch !== this.#state.scopeEpoch;
    this.#state = state;
    this.#target = target;
    if (changed) this.#reset();
    const connected = this.#live && !this.#wasReadable;
    this.#wasReadable = this.#live;
    if (!this.#live && this.dialog.open) this.dialog.close();
    if (changed || connected || state.dataVersion !== this.#version) {
      this.#version = state.dataVersion;
      void this.#refresh();
    }
    this.#paint();
  }

  /** A request is on its way, or the Hub's answer to it is being read. */
  get busy(): boolean {
    return this.#sending;
  }
  get showsUnanswered(): boolean {
    return !this.root.hidden && this.#live && Boolean(this.#target?.unanswered);
  }

  /** Why the Hub's answer brings no Merge button, once it is here: facts from
   * GitHub are missing or old, or what stands here says why. A merge under way
   * withholds nothing: it was asked for. */
  get withheld(): Withheld | undefined {
    const item = this.#item;
    if (!item || this.#comparable(item)) return undefined;
    if (!this.#isShown(item)) return "stated";
    const { wish, unavailable: cannot, waitsFor } = item;
    if (wish && !["ended", "needs-person"].includes(wish.stage))
      return undefined;
    return !cannot &&
      wish?.stage !== "needs-person" &&
      waitsFor.includes("evidence")
      ? "facts"
      : "stated";
  }

  dispose(): void {
    this.#reset();
    this.#target = undefined;
  }

  #reset(): void {
    this.#scope.abort();
    this.#scope = new AbortController();
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#reading = false;
    this.#refreshAgain = false;
    this.#sending = false;
    this.#item = undefined;
    this.#restoreRetry();
    this.#stamp = "";
    this.#confirmed = undefined;
    this.#paintKey = "";
    this.root.style.minBlockSize = "";
    if (this.dialog.open) this.dialog.close();
  }

  #pendingKey() {
    const { authority } = this.#state;
    const target = this.#target;
    if (!authority || !target) return undefined;
    return `jig:pending-merge:${JSON.stringify([
      authority.instanceId,
      authority.principalId,
      target.repoId,
      target.prNumber,
    ])}`;
  }

  #restoreRetry(): void {
    this.#retry = undefined;
    this.#note = "";
    const key = this.#pendingKey();
    if (!key || !this.#allowed) return;
    try {
      const wish = pendingMerge(key);
      if (!wish) return;
      this.#retry = (signal) => this.#recordWish(key, wish, signal);
      this.#note = "Checking whether Jig got this.";
    } catch (error) {
      if (error instanceof MergeStorageError) this.#note = error.message;
    }
  }

  async #recordWish(key: string, wish: Wish, signal: AbortSignal) {
    try {
      await this.#viewer.change("merge.wish", wish, signal);
    } catch (error) {
      if (!(error instanceof ViewerRefusal)) throw error;
      await clearPendingMerge(key, wish);
      throw error;
    }
    await clearPendingMerge(key, wish);
    if (wish.mode === "merge")
      this.#asked?.record(wish.workId, wish.expectedHeadSha);
    // An answered request for an earlier commit is not this card's.
    const shown = this.#target?.occurrenceId;
    if (
      !signal.aborted &&
      wish.mode === "merge" &&
      (shown === undefined || shown === wish.expectedOccurrenceId)
    )
      this.#recorded?.(wish.workId);
  }

  async #keepWish(
    key: string,
    wish: Wish,
    signal: AbortSignal,
  ): Promise<boolean> {
    const saved = await keepPendingMerge(key, wish, signal);
    if (signal.aborted) return false;
    this.#retry = (abort) => this.#recordWish(key, saved, abort);
    if (saved.idempotencyKey === wish.idempotencyKey) return true;
    this.#note =
      "An earlier merge request is unanswered. Check that request first.";
    return false;
  }

  get #allowed() {
    return this.#state.authority?.capabilities.includes("work.merge") === true;
  }

  /** Who may take back another person's request to merge. */
  get #canCancel() {
    return (
      this.#target !== undefined && mayOperate(this.#state, this.#target.repoId)
    );
  }

  get #live() {
    return (
      !this.#scope.signal.aborted &&
      (this.#state.phase === "live" ||
        (this.#state.parallelWork === true &&
          this.#viewer.openWork.confirmed(this.#target?.workId)))
    );
  }

  async #read(signal: AbortSignal): Promise<MergeControl | undefined> {
    const target = this.#target;
    if (!target || !this.#live || (!this.#allowed && !this.#canCancel))
      return undefined;
    const reply = await this.#viewer.merge(target.workId, signal);
    const matches = reply.items.filter(
      (item) =>
        item.workId === target.workId &&
        item.repoId === target.repoId &&
        item.prNumber === target.prNumber,
    );
    if (signal.aborted || reply.truncated || matches.length !== 1)
      return undefined;
    return matches[0];
  }

  /** What can be confirmed of `item`, if it is still what the card shows. */
  #comparable(item: MergeControl | undefined): Confirmation | undefined {
    return item && this.#isShown(item) ? confirmation(item) : undefined;
  }

  #isShown({ occurrenceId }: MergeControl): boolean {
    const shown = this.#target?.occurrenceId;
    return shown === undefined || shown === occurrenceId;
  }

  async #refresh(): Promise<void> {
    if (!this.#target || !this.#live) return;
    if (!this.#allowed && !this.#canCancel) return;
    if (this.#reading) {
      this.#refreshAgain = true;
      return;
    }
    this.#reading = true;
    const { signal } = this.#scope;
    try {
      const item = await this.#read(signal);
      if (signal.aborted || this.#refreshAgain) return;
      this.#item = item;
      this.#stamp = this.#item ? utcText(deviceNow()) : "";
      this.#checkConfirmation(item);
    } catch (error) {
      if (!signal.aborted) {
        this.#item = undefined;
        if (error instanceof ViewerRefusal)
          this.#note = refusalText(error.code);
        this.#invalidateDialog();
      }
    } finally {
      if (!signal.aborted) this.#finishRead();
    }
  }

  #finishRead(): void {
    this.#reading = false;
    clearTimeout(this.#timer);
    if (this.#refreshAgain) {
      this.#refreshAgain = false;
      void this.#refresh();
      return;
    }
    this.#timer = setTimeout(() => void this.#refresh(), 20_000);
    this.#paint();
  }

  #checkConfirmation(item: MergeControl | undefined): void {
    if (!this.#confirmed) return;
    const current = this.#comparable(item);
    if (!current || !sameConfirmation(this.#confirmed, current))
      this.#invalidateDialog();
  }

  #invalidateDialog(): void {
    if (!this.dialog.open) return;
    const note = this.dialog.querySelector("[data-confirmation-notice]");
    if (note) note.textContent = changedConfirmation;
    const button = this.dialog.querySelector<HTMLButtonElement>(
      "[data-confirm-merge]",
    );
    if (button) button.disabled = true;
  }

  #open(shown: Confirmation): void {
    this.#confirmed = shown;
    // A first pick stands open without a choice. Asking to merge chooses it,
    // or the pane would move on when the merge takes it off the list.
    const chosen =
      this.#target &&
      (this.#target.at ?? relayHref("merge", this.#target.workId));
    if (chosen && location.hash !== chosen) location.replace(chosen);
    const yes = mergeAction(() => void this.#confirm(shown));
    yes.dataset.confirmMerge = "";
    const ack = h("input");
    ack.type = "checkbox";
    if (shown.protectedPaths) {
      yes.disabled = true;
      ack.addEventListener("change", () => {
        yes.disabled =
          !ack.checked ||
          !!this.dialog.querySelector("[data-confirmation-notice]")
            ?.textContent;
      });
    }
    const note = h("p", "");
    note.setAttribute("role", "status");
    note.dataset.confirmationNotice = "";
    const cancel = action("Cancel", () => this.dialog.close());
    cancel.autofocus = true;
    this.dialog.replaceChildren(
      h(
        "p",
        "eyebrow",
        repoName(shown.repoId, false, this.#state.view?.repoIcons),
        ` · Pull request #${shown.prNumber}`,
      ),
      h("h2", "", "Merge?"),
      ...evidence(shown),
      ...(shown.protectedPaths
        ? [h("label", "", ack, " I’ve read these files")]
        : []),
      note,
      h("div", "merge-confirmation-actions", cancel, yes),
    );
    this.dialog.showModal();
  }

  async #confirm(shown: Confirmation): Promise<void> {
    const key = this.#pendingKey();
    if (!key || this.#sending || !this.#live || !this.#allowed) return;
    this.#sending = true;
    const { signal } = this.#scope;
    try {
      const comparable = this.#comparable(await this.#read(signal));
      const request =
        comparable &&
        sameConfirmation(shown, comparable) &&
        (await confirmedWish(comparable));
      if (signal.aborted) return;
      // Closing the dialog while the read was out means the person said no.
      if (this.#confirmed !== shown || !this.dialog.open) return;
      if (!request) {
        this.#invalidateDialog();
        return;
      }
      this.dialog.close();
      await this.#submit(
        (abort) => this.#sendWish(key, request, abort),
        signal,
      );
    } catch (error) {
      if (!signal.aborted) {
        this.#note = refusalText(code(error));
        this.#invalidateDialog();
      }
    } finally {
      this.#done(signal);
    }
  }

  /** A refused wish is not sent again on what stands now: the person saw what
   * stood before. */
  async #sendWish(key: string, request: Wish, signal: AbortSignal) {
    if (await this.#keepWish(key, request, signal))
      await this.#recordWish(key, request, signal);
  }

  async #submit(send: Send, signal: AbortSignal): Promise<void> {
    this.#retry = send;
    this.#note = "Checking whether Jig got this.";
    this.#paint();
    try {
      try {
        await send(signal);
      } catch (error) {
        if (
          signal.aborted ||
          error instanceof ViewerRefusal ||
          error instanceof MergeStorageError ||
          !this.#retry
        )
          throw error;
        await this.#retry(signal);
      }
      if (!signal.aborted) this.#restoreRetry();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof MergeStorageError) this.#note = error.message;
      if (error instanceof ViewerRefusal) {
        this.#note = refusalText(error.code);
        this.#retry = undefined;
      }
    }
    if (!signal.aborted) await this.#refresh();
  }

  #run(send: Send): void {
    if (!this.#live || this.#sending) return;
    this.#sending = true;
    const { signal } = this.#scope;
    void this.#submit(send, signal).finally(() => this.#done(signal));
  }

  #done(signal: AbortSignal): void {
    if (signal.aborted) return;
    this.#sending = false;
    this.#paint();
  }

  #switch(on: boolean, run: () => void): HTMLElement {
    const waits = this.#sending || this.#retry !== undefined;
    const button = action("Merge when ready", () => {
      if (!waits) run();
    });
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(on));
    // It stays in its place, with the focus, while Jig is asked.
    if (waits) button.setAttribute("aria-disabled", "true");
    const item = this.#item;
    return h(
      "div",
      "",
      button,
      h("p", "", `${item?.title ?? ""} · ${item?.headSha?.slice(0, 7) ?? ""}`),
      h(
        "p",
        "",
        "This stays on when Jig pushes a repair to this pull request and ends when someone else pushes.",
      ),
    );
  }

  #switchOn(item: MergeControl): void {
    const key = this.#pendingKey();
    if (!key || !item.headSha || !item.baseRef || !item.title) return;
    const request: Wish = {
      ...occurrenceOf(item),
      workId: item.workId,
      prNumber: item.prNumber,
      mode: "when-ready",
      expectedHeadSha: item.headSha,
      expectedBaseRef: item.baseRef,
      expectedEvidenceRevision: item.evidenceRevision,
      idempotencyKey: randomHex(16),
    };
    this.#run((signal) => this.#sendWish(key, request, signal));
  }

  #cancelWish(
    workId: string,
    requestId: string,
    standing: boolean,
  ): HTMLElement {
    const cancel = () => {
      const idempotencyKey = randomHex(16);
      this.#run((signal) =>
        this.#viewer.change(
          "merge.withdraw",
          { workId, requestId, idempotencyKey },
          signal,
        ),
      );
    };
    return standing
      ? this.#switch(true, cancel)
      : action("Cancel merge", cancel);
  }

  /** One button for each hold. A Hub that names none gets no button. */
  #releases({
    workId,
    evidenceRevision,
    holds,
  }: NonNullable<MergeControl["releases"]>[number]): HTMLElement[] {
    if (!holds) return [h("p", "", UNNAMED_HOLDS)];
    return namedHolds(holds).map(({ holdId, name }) =>
      this.#lift(`Lift ${name}`, workId, evidenceRevision, holdId),
    );
  }

  #lift(
    label: string,
    workId: string,
    evidenceRevision: number,
    holdId: string,
  ): HTMLElement {
    return action(label, () => {
      const request = {
        workId,
        holdId,
        expectedEvidenceRevision: evidenceRevision,
        idempotencyKey: randomHex(16),
      };
      this.#run((signal) =>
        this.#viewer.change("work.release", request, signal),
      );
    });
  }

  #mayWithdraw(item: MergeControl): boolean {
    return (
      this.#canCancel || (this.#allowed && item.unavailable !== "not-permitted")
    );
  }

  #actions(item: MergeControl): HTMLElement[] {
    if (!this.#live) return [];
    const controls = this.#controls(item);
    return this.#sending || this.#retry
      ? controls.filter((control) => control.querySelector('[role="switch"]'))
      : controls;
  }

  #controls(item: MergeControl): HTMLElement[] {
    if (!this.#isShown(item)) return this.#elsewhere(item);
    const { wish, workId } = item;
    if (this.#state.phase !== "live") return this.#earlyOffer(item);
    if (wish && ["merged", "verifying"].includes(wish.stage)) return [];
    if (
      wish &&
      this.#mayWithdraw(item) &&
      ["waiting", "checking", "sending"].includes(wish.stage)
    )
      return [
        this.#cancelWish(workId, wish.requestId, wish.mode === "when-ready"),
      ];
    const releases = mayOperate(this.#state, item.repoId)
      ? (item.releases ?? []).flatMap((release) => this.#releases(release))
      : [];
    return releases.length ? releases : this.#offer(item);
  }

  #earlyOffer(item: MergeControl): HTMLElement[] {
    const shown = confirmation(item);
    const current =
      shown &&
      this.#viewer.openWork.allows("merge.wish", {
        workId: shown.workId,
        mode: "merge",
        expectedEvidenceRevision: shown.evidenceRevision,
        expectedOccurrenceId: shown.occurrenceId,
      });
    return current && this.#allowed && !item.wish
      ? [this.#mergeControl(shown)]
      : [];
  }

  #mergeControl(shown: Confirmation): HTMLElement {
    const page = this.#target?.mergedAt;
    return page
      ? link("Open in Merge", page, "button subtle")
      : mergeAction(() => this.#open(shown));
  }

  /** The commit all of this is about, where the page does not show it. */
  #commit(item: MergeControl | undefined): HTMLElement[] {
    if (!this.#target?.mergedAt || !item?.headSha || !item.baseRef) return [];
    return [
      h(
        "p",
        "merge-id",
        h("code", "", item.headSha.slice(0, 7)),
        " → ",
        h("code", "", item.baseRef),
      ),
    ];
  }

  /** Merge shows what stands now, where a card's commit is not known to. */
  #elsewhere({ workId, occurrenceId }: MergeControl): HTMLElement[] {
    const href = relayHref("merge", workId);
    return occurrenceId === undefined
      ? [link("Open in Merge", href, "button subtle")]
      : [
          h(
            "p",
            "",
            "This pull request has a newer commit or newer evidence than this card.",
          ),
          link("Look again in Merge", href, "button subtle"),
        ];
  }

  #offer(item: MergeControl): HTMLElement[] {
    if (!this.#allowed) return [];
    const { wish } = item;
    if (item.whenReady === "off" && item.headSha && item.baseRef && item.title)
      return [
        this.#switch(false, () => this.#switchOn(item)),
        ...(item.waitsFor.includes("evidence") ? this.#onGitHub(item) : []),
      ];
    const shown = wish?.stage !== "needs-person" && confirmation(item);
    if (shown) return [this.#mergeControl(shown)];
    if (item.button === "merge")
      return [
        h(
          "p",
          "",
          "The full comparison is unavailable. Review this pull request on GitHub.",
        ),
      ];
    return this.#onGitHub(item);
  }

  /** The pull request on GitHub, where a person goes on from here. */
  #onGitHub({ unavailable: cannot, waitsFor, wish }: MergeControl) {
    const url = this.#target?.url;
    if (
      !url ||
      !(
        cannot === "held" ||
        cannot === "no-merge-identity" ||
        cannot === "too-many-protected-paths" ||
        waitsFor.includes("evidence") ||
        wish?.stage === "needs-person"
      )
    )
      return [];
    return [
      sourceLink(
        cannot === "held"
          ? "Remove the hold label on GitHub"
          : "View on GitHub",
        url,
      ),
    ];
  }

  #retryButton(): HTMLElement[] {
    if (
      !this.#retry ||
      this.#sending ||
      !this.#live ||
      !this.#allowed ||
      this.#item?.unavailable === "no-merge-identity"
    )
      return [];
    return [
      action("Check request", () => {
        if (this.#retry) this.#run(this.#retry);
      }),
    ];
  }

  #askAgain(workId: string | undefined): HTMLElement[] {
    if (
      !workId ||
      !this.#allowed ||
      this.#sending ||
      this.#retry ||
      this.#state.phase !== "live"
    )
      return [];
    return [
      action("Ask again", () =>
        this.#run((signal) => this.#viewer.merge(workId, signal, true)),
      ),
    ];
  }

  #status(): readonly [string, string] {
    if (this.#live && this.#target?.unanswered)
      return ["No answer from the forge", this.#target.unanswered];
    if (this.#live && this.#item) return status(this.#item, this.#reason());
    const offline = this.#stamp
      ? `Can’t reach Jig. Last update on ${this.#stamp}. Merge controls are off.`
      : "Waiting for Jig.";
    return ["Checking again", offline];
  }

  /** Who acts next, under the Hub's own answer while it waits. */
  #nextActor(): HTMLElement[] {
    if (this.#note || this.#sending || this.#retry) return [];
    if (!this.#live || this.#target?.unanswered || !this.#item) return [];
    const text = nextActor(this.#item);
    if (!text) return [];
    const line = h("p", "", text);
    line.dataset.mergeNext = "";
    return [line];
  }

  /** What the heading shows, for whoever waits on the pane: a request on its
   * way, the forge's silence the work row reports, the Hub's answer to Merge,
   * or a wait for Jig. */
  #shows(): "sending" | "unanswered" | "answered" | "checking" {
    if (this.#sending || this.#retry) return "sending";
    if (this.#live && this.#target?.unanswered) return "unanswered";
    if (this.#live && this.#item) return "answered";
    return "checking";
  }

  /** At the end of a page a shorter answer would scroll all above it. */
  #keepHeight(): void {
    const { offsetHeight, style } = this.root;
    style.minBlockSize = `${offsetHeight}px`;
  }

  #reason = () => this.#state.view?.rows.get(this.#item?.workId ?? "")?.reason;
  #paint(): void {
    const key = JSON.stringify([
      this.#item,
      this.#note,
      this.#sending,
      this.#live,
      // Before the feed is live only a Merge button may show; the switch and
      // "Ask again" come with the live feed, even for an unchanged answer.
      this.#state.phase === "live",
      !!this.#retry,
      this.#allowed,
      this.#canCancel,
      !!this.#target && mayOperate(this.#state, this.#target.repoId),
      this.#target?.url,
      this.#target?.unanswered,
      this.#reason(),
    ]);
    if (key === this.#paintKey) return;
    this.#paintKey = key;
    this.root.hidden = !this.#target || (!this.#allowed && !this.#canCancel);
    if (this.root.hidden) this.root.replaceChildren();
    else this.#paintStatus();
    this.#painted?.();
  }

  #paintStatus(): void {
    const item = this.#item;
    const waiting = this.#live && this.#target?.unanswered;
    const [title, message] = this.#status();
    const heading = h(
      "strong",
      "",
      this.#sending || this.#retry ? "Checking Jig" : title,
    );
    heading.tabIndex = -1;
    heading.dataset.tone =
      title === "Ready" || title === "Merged"
        ? "ready"
        : title === "On hold"
          ? "stopped"
          : "pending";
    heading.dataset.focus = "merge-status";
    heading.dataset.mergeStatus = this.#shows();
    replaceWithFocus(
      this.root,
      heading,
      ...this.#commit(item),
      ...paintCopy(this.#note, message, Boolean(waiting)),
      ...this.#nextActor(),
      ...(item ? this.#actions(item) : []),
      ...this.#askAgain(waiting ? this.#target?.workId : undefined),
      ...this.#retryButton(),
      ...mergeBranchQueue(item, this.#target?.pullAt),
    );
    if (this.#target?.mergedAt) this.#keepHeight();
  }
}
