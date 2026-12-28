import type {
  PublicationDecideRequest,
  PublicationPreview,
  PublicationShowReply,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { button, h, link, timestamp } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { revealProse } from "./prose.ts";
import { relayHref, type Route } from "./routes.ts";
import {
  diagnostic,
  randomHex,
  ViewerError,
  ViewerRefusal,
} from "./protocol.ts";

type Status = PublicationShowReply["payload"];
type Intent = PublicationDecideRequest["payload"];

async function matchesPreview(preview: PublicationPreview): Promise<boolean> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", publicationPreviewBytes(preview)),
  );
  return (
    preview.digest ===
    `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`
  );
}

/** An agent chose these names. A character that shows nothing, or that turns
 * the order of its neighbours around, shows as its code point. */
const revealed = (text: string) =>
  text.replace(
    /[\p{C}\p{Zl}\p{Zp}]/gu,
    (hidden) =>
      `‹U+${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}›`,
  );

function summary(status: Status) {
  const decision = status.decision;
  if (!decision) return undefined;
  const label = {
    approved: "Publish requested",
    withdrawn: "Publish withdrawn",
    expired: "Publish request expired",
  }[decision.state];
  return h(
    "p",
    "",
    label,
    " by ",
    decision.actor,
    " · ",
    timestamp(decision.recordedAtMs),
  );
}

/** Every path the result changes, for a page that decides without Work. */
function changedFiles({ files, protectedFiles }: PublicationPreview) {
  const count = `${files.length} changed ${files.length === 1 ? "file" : "files"}`;
  return [
    h(
      "details",
      "",
      h("summary", "", count),
      h(
        "ul",
        "",
        ...files.map((path) => h("li", "", h("code", "", revealed(path)))),
      ),
    ),
    ...(protectedFiles.length
      ? []
      : [h("p", "muted", "None of the changed files is protected.")]),
  ];
}

/** The protected paths that this result changes: what a person must see
 * before it goes to its pull request. The rest is checked there. */
function protectedList(preview: PublicationPreview) {
  if (!preview.protectedFiles.length) return [];
  return [
    h("p", "", "This result changes protected paths:"),
    h(
      "ul",
      "",
      ...preview.protectedFiles.map((path) =>
        h("li", "", h("code", "", revealed(path))),
      ),
    ),
  ];
}

function problem(error: unknown) {
  if (error instanceof ViewerError) {
    if (error.code === "stale-revision")
      return "This result changed or ended. Read its current paths before publishing.";
    if (error.code === "already-consumed")
      return "Publishing has already started.";
    if (error.code === "work-stopped")
      return "This was not published: a hold or stop is in force on this work. Release it in Work, then publish.";
    if (error.code === "effect-forbidden")
      return "Publishing is unavailable for this result.";
  }
  return diagnostic(error, "Jig could not confirm the decision.");
}

/** How long an item stays chosen before its result is asked for: the keyboard
 * passes many on its way to one. */
const STEADY_MS = 150;

export class PublicationReview {
  readonly root = h("section", "publication-review");
  readonly #viewer: LiveViewer;
  #session: AbortController | undefined;
  #key = "";
  #status: Status | undefined;
  #message: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending = false;
  #early = false;
  #retry: Intent | undefined;
  #showRevision = false;
  /** The Inbox item on whose card this stands, if it is one. */
  #shown: string | undefined;
  readonly #recorded: ((workId: string) => void) | undefined;

  /** `recorded` hears of each Publish the Hub has recorded. */
  constructor(viewer: LiveViewer, recorded?: (workId: string) => void) {
    this.#viewer = viewer;
    this.#recorded = recorded;
  }

  update(
    state: LiveState,
    route: Route,
    workId: string | undefined,
    inboxOccurrence?: string,
  ): void {
    const { authority } = state;
    const earlyChanged = this.#early !== (state.phase === "catching-up");
    this.#early = state.phase === "catching-up";
    const available =
      (route.section === "work" || route.section === "inbox") &&
      workId &&
      (state.phase === "live" || this.#viewer.openWork.confirmed(workId)) &&
      !state.kept &&
      authority?.principalKind === "human" &&
      authority.capabilities.includes("work.operate") &&
      authority.capabilities.includes("work.read");
    const key = available
      ? JSON.stringify([state.scopeEpoch, workId, inboxOccurrence])
      : "";
    if (key === this.#key) {
      if (earlyChanged && this.#status && workId && this.#session)
        this.#render(workId, this.#session.signal);
      return;
    }
    this.dispose();
    this.#key = key;
    this.#showRevision = route.section === "inbox";
    this.#shown = this.#showRevision ? inboxOccurrence : undefined;
    if (available) {
      if (this.#showRevision)
        this.root.replaceChildren(
          h("p", "muted", "Reading the prepared change…"),
        );
      this.#session = new AbortController();
      const { signal } = this.#session;
      this.#timer = setTimeout(
        () => void this.#load(workId, signal),
        STEADY_MS,
      );
    }
  }

  get busy(): boolean {
    return this.#sending;
  }

  dispose(): void {
    this.#session?.abort();
    this.#session = undefined;
    clearTimeout(this.#timer);
    this.#key = "";
    this.#status = undefined;
    this.#message = undefined;
    this.#retry = undefined;
    this.#sending = false;
    this.root.replaceChildren();
  }

  async #load(workId: string, signal: AbortSignal): Promise<void> {
    clearTimeout(this.#timer);
    try {
      const status = await this.#viewer.publication(workId, signal);
      if (status.preview && !(await matchesPreview(status.preview)))
        throw new ViewerRefusal("stale-revision");
      if (signal.aborted) return;
      if (
        this.#status?.preview?.digest !== status.preview?.digest ||
        this.#status?.attempt !== status.attempt ||
        this.#status?.occurrenceId !== status.occurrenceId
      )
        this.#retry = undefined;
      const changed =
        JSON.stringify(this.#status) !==
        JSON.stringify({ ...status, serverTimeMs: 0 });
      this.#status = { ...status, serverTimeMs: 0 };
      if (changed && !this.#sending) this.#render(workId, signal);
    } catch (error) {
      if (!signal.aborted) {
        this.#status = undefined;
        this.root.replaceChildren(...this.#unread(error));
      }
    } finally {
      if (!signal.aborted)
        this.#timer = setTimeout(() => {
          if (!this.#sending) void this.#load(workId, signal);
        }, 15_000);
    }
  }

  /** What a result that could not be read leaves on the page. */
  #unread(error: unknown): HTMLElement[] {
    if (error instanceof ViewerError && error.code === "stale-revision")
      return [h("p", "", problem(error))];
    return this.#showRevision
      ? [
          h(
            "p",
            "",
            "The prepared change cannot be read now. Jig asks again shortly.",
          ),
        ]
      : [];
  }

  #matches(intent: Intent): boolean {
    const status = this.#status;
    return (
      !!status?.canApprove &&
      status.occurrenceId === intent.expectedOccurrenceId &&
      status.attempt === intent.attempt &&
      status.preview?.digest === intent.digest &&
      (!this.#early ||
        this.#viewer.openWork.allows("work.publication.decide", intent))
    );
  }

  async #submit(intent: Intent, signal: AbortSignal): Promise<void> {
    if (this.#sending || signal.aborted || !this.#matches(intent)) return;
    this.#sending = true;
    clearTimeout(this.#timer);
    this.#message = undefined;
    this.#render(intent.workId, signal);
    try {
      await this.#viewer.change("work.publication.decide", intent, signal);
      if (signal.aborted) return;
      this.#recorded?.(intent.workId);
      this.#retry = undefined;
      this.#message = "Publish recorded. Waiting to publish.";
    } catch (error) {
      if (signal.aborted) return;
      this.#retry = error instanceof ViewerRefusal ? undefined : intent;
      this.#message =
        this.#status?.preview?.round &&
        error instanceof ViewerError &&
        error.code === "stale-revision"
          ? "The pull request changed or the round ended."
          : problem(error);
      if (error instanceof ViewerRefusal) this.#status = undefined;
    } finally {
      if (!signal.aborted) {
        this.#sending = false;
        this.#render(intent.workId, signal);
        await this.#load(intent.workId, signal);
      }
    }
  }

  /** What stands on a card for a result that is not known to be its own. */
  #elsewhere(workId: string, status: Status): HTMLElement[] | undefined {
    if (!this.#shown || !status.preview || status.occurrenceId === this.#shown)
      return undefined;
    const href = relayHref("work", workId);
    // The decision itself makes another occurrence of the same result.
    const decided = status.decision?.state === "approved" && summary(status);
    if (decided) return [decided, link("Open in Work", href, "button subtle")];
    return status.occurrenceId === undefined
      ? [link("Review in Work", href, "button subtle")]
      : [
          h("p", "", "A newer result has replaced the one on this card."),
          link("Look again in Work", href, "button subtle"),
        ];
  }

  #render(workId: string, signal: AbortSignal): void {
    const status = this.#status;
    const elsewhere = status && this.#elsewhere(workId, status);
    const content: HTMLElement[] = elsewhere ?? [];
    if (status && !elsewhere) {
      const receipt = summary(status);
      if (receipt) content.push(receipt);
      if (status.roundMoved)
        content.push(
          h(
            "p",
            "",
            "The pull request’s head or base moved. This round can no longer publish.",
          ),
        );
      if (status.preview && status.attempt !== undefined)
        content.push(
          this.#controls(
            workId,
            status.preview,
            status.attempt,
            status,
            signal,
          ),
        );
    }
    const message = h(
      "p",
      "",
      this.#sending ? "Recording decision…" : this.#message,
    );
    message.setAttribute("role", "status");
    if (this.#sending || this.#message) content.push(message);
    this.root.replaceChildren(...content);
  }

  #controls(
    workId: string,
    preview: PublicationPreview,
    attempt: number,
    status: Status,
    signal: AbortSignal,
  ) {
    const group = h(
      "div",
      "publication-result",
      ...(this.#showRevision
        ? [
            h("p", "", h("strong", "", revealed(preview.title))),
            h(
              "p",
              "",
              "Commit ",
              h("code", "inbox-publication-commit", preview.commit),
            ),
            status.canApprove && preview.diff
              ? h(
                  "details",
                  "",
                  h("summary", "", "View patch"),
                  h(
                    "pre",
                    "inbox-publication-patch",
                    revealProse(preview.diff),
                  ),
                )
              : undefined,
            ...changedFiles(preview),
          ]
        : []),
      ...protectedList(preview),
    );
    if (!status.canApprove) return group;
    const intent: Intent = this.#retry ?? {
      workId,
      attempt,
      digest: preview.digest,
      ...(status.occurrenceId === undefined
        ? {}
        : { expectedOccurrenceId: status.occurrenceId }),
      action: "approve",
      idempotencyKey: randomHex(16),
      ...(preview.protectedFiles.length ? { protectedFilesRead: true } : {}),
    };
    const publish = button(
      preview.protectedFiles.length
        ? "Publish result that changes protected paths"
        : "Publish",
      "button primary",
    );
    publish.addEventListener("click", () => void this.#submit(intent, signal));
    publish.disabled =
      this.#sending ||
      (this.#early &&
        !this.#viewer.openWork.allows("work.publication.decide", intent));
    group.append(publish);
    return group;
  }
}
