import type {
  PublicationDecideRequest,
  PublicationPreview,
  PublicationShowReply,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { button, h, timestamp } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import type { Route } from "./routes.ts";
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

/** An agent wrote this text. A character that shows nothing, or that turns the
 * order of its neighbours around, shows as its code point. */
const revealed = (text: string) =>
  text.replace(
    /(?![\n\t])[\p{C}\p{Zl}\p{Zp}]/gu,
    (hidden) =>
      `‹U+${(hidden.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}›`,
  );

function summary(status: Status) {
  const decision = status.decision;
  if (!decision) return undefined;
  const label = {
    approved: "Approved",
    withdrawn: "Approval withdrawn",
    expired: "Approval expired",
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

function roundContent(
  round: NonNullable<PublicationPreview["round"]>,
  inputs: Status["roundInputs"],
) {
  return [
    h("p", "", `Pull request #${round.prNumber}`),
    h("p", "", "Head ", h("code", "", round.headSha)),
    h(
      "p",
      "",
      "Base ",
      revealed(round.baseBranch),
      " ",
      h("code", "", round.baseSha),
    ),
    ...(inputs?.length
      ? [h("ul", "", ...inputs.map((input) => h("li", "", revealed(input))))]
      : []),
    ...(round.replies.length
      ? [
          h("h4", "", "Replies to post"),
          ...round.replies.map((reply) =>
            h(
              "div",
              "",
              h(
                "p",
                "",
                revealed(reply.threadId),
                reply.resolve && " · Resolve thread",
              ),
              h(
                "div",
                "publication-text",
                revealed(
                  reply.body.replace(
                    /\n\n<!-- jig:reply [0-9a-f]{32} -->$/,
                    "",
                  ),
                ),
              ),
            ),
          ),
        ]
      : []),
  ];
}

function conflictLabel(
  path: string,
  conflict: NonNullable<PublicationPreview["round"]>["conflict"],
) {
  if (!conflict) return false;
  if (conflict.outside.includes(path)) return " · Edited outside the conflict";
  const file = conflict.files.find((entry) => entry.path === path);
  if (!file) return false;
  return {
    branch: " · Conflict · Kept the pull request’s version",
    base: " · Conflict · Kept the base’s version",
    resolved: " · Conflict",
  }[file.side ?? "resolved"];
}

function reviewContent(
  preview: PublicationPreview,
  inputs: Status["roundInputs"],
) {
  const files = h(
    "ul",
    "",
    ...preview.files.map((path) =>
      h(
        "li",
        "",
        h("code", "", revealed(path)),
        preview.protectedFiles.includes(path) && " · Protected",
        conflictLabel(path, preview.round?.conflict),
      ),
    ),
  );
  const diff =
    preview.round && !preview.round.patchDigest
      ? h("p", "", "This round only replies to review threads.")
      : preview.round?.conflict && preview.diff === ""
        ? h(
            "p",
            "",
            "The merge keeps the pull request’s current file contents.",
          )
        : preview.diff === undefined
          ? h(
              "p",
              "muted",
              "The change is not shown: it is too long or not plain text. Read the commit on its host before you approve.",
            )
          : h(
              "details",
              "",
              h("summary", "", "Change"),
              h("pre", "command-text", revealed(preview.diff)),
            );
  return [
    h("h3", "", revealed(preview.title)),
    ...(preview.round ? roundContent(preview.round, inputs) : []),
    h("p", "mono", preview.commit),
    h("div", "publication-text", revealed(preview.body)),
    h("h4", "", "Changed files"),
    files,
    // Every other line of a diff starts with a sign or a header of its own.
    /^Binary files .* differ$/m.test(preview.diff ?? "") &&
      h(
        "p",
        "muted",
        "Some files are not plain text. Their change is not shown: read it on its host before you approve.",
      ),
    diff,
  ].filter((part) => part !== false);
}

function problem(error: unknown) {
  if (error instanceof ViewerError) {
    if (error.code === "stale-revision")
      return "This result changed or ended. Review the current result before deciding.";
    if (error.code === "already-consumed")
      return "The host already started publishing this result.";
    if (error.code === "effect-forbidden")
      return "Approval is unavailable. Use a computer for protected files.";
  }
  return diagnostic(error, "The Hub could not confirm the decision.");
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
  #confirming = false;
  #retry: Intent | undefined;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
  }

  update(state: LiveState, route: Route, workId: string | undefined): void {
    const { authority } = state;
    const available =
      route.section === "work" &&
      workId &&
      state.phase === "live" &&
      authority?.principalKind === "human" &&
      authority.capabilities.includes("work.operate") &&
      authority.capabilities.includes("work.read");
    const key = available ? JSON.stringify([state.scopeEpoch, workId]) : "";
    if (key === this.#key) return;
    this.dispose();
    this.#key = key;
    if (available) {
      this.#session = new AbortController();
      const { signal } = this.#session;
      this.#timer = setTimeout(
        () => void this.#load(workId, signal),
        STEADY_MS,
      );
    }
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
    this.#confirming = false;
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
        this.#status?.attempt !== status.attempt
      ) {
        this.#confirming = false;
        this.#retry = undefined;
      }
      const changed =
        JSON.stringify(this.#status) !==
        JSON.stringify({ ...status, serverTimeMs: 0 });
      this.#status = { ...status, serverTimeMs: 0 };
      if (changed && !this.#sending) this.#render(workId, signal);
    } catch (error) {
      if (!signal.aborted) {
        this.#status = undefined;
        this.#confirming = false;
        this.root.replaceChildren();
        if (error instanceof ViewerError && error.code === "stale-revision")
          this.root.append(h("p", "", problem(error)));
      }
    } finally {
      if (!signal.aborted)
        this.#timer = setTimeout(() => {
          if (!this.#sending) void this.#load(workId, signal);
        }, 15_000);
    }
  }

  async #submit(intent: Intent, signal: AbortSignal): Promise<void> {
    if (this.#sending || signal.aborted) return;
    this.#sending = true;
    clearTimeout(this.#timer);
    this.#message = undefined;
    this.#render(intent.workId, signal);
    try {
      await this.#viewer.change("work.publication.decide", intent, signal);
      if (signal.aborted) return;
      this.#retry = undefined;
      this.#confirming = false;
      this.#message =
        intent.action === "approve"
          ? "Approval recorded. Waiting for the host."
          : "Approval withdrawn.";
    } catch (error) {
      if (signal.aborted) return;
      this.#retry = error instanceof ViewerRefusal ? undefined : intent;
      this.#confirming = false;
      this.#message =
        intent.action === "approve" &&
        this.#status?.preview?.round &&
        error instanceof ViewerError &&
        error.code === "stale-revision"
          ? "The pull request changed or the round ended. Review its current head before approving."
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

  #render(workId: string, signal: AbortSignal): void {
    const status = this.#status;
    const content: HTMLElement[] = [];
    if (status) {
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
    const submit = (action: Intent["action"], protectedFilesRead?: boolean) =>
      this.#submit(
        {
          workId,
          attempt,
          digest: preview.digest,
          action,
          idempotencyKey: randomHex(16),
          ...(protectedFilesRead ? { protectedFilesRead } : {}),
        },
        signal,
      );
    const group = h("div", "publication-result");
    if (this.#retry) {
      const retry = this.#retry;
      const again = button("Retry decision");
      again.addEventListener("click", () => void this.#submit(retry, signal));
      again.disabled = this.#sending;
      group.append(again);
    } else if (status.canWithdraw) {
      const withdraw = button("Withdraw approval", "button subtle");
      withdraw.addEventListener("click", () => void submit("withdraw"));
      withdraw.disabled = this.#sending;
      group.append(withdraw);
    } else if (status.canApprove && this.#confirming) {
      const accept = button("Approve result", "button primary");
      const cancel = button("Cancel", "button subtle");
      cancel.addEventListener("click", () => {
        this.#confirming = false;
        this.#render(workId, signal);
        this.root.querySelector("button")?.focus();
      });
      const read = h("input");
      read.type = "checkbox";
      const protectedChange = preview.protectedFiles.length > 0;
      accept.disabled = protectedChange || this.#sending;
      read.addEventListener("change", () => {
        accept.disabled = !read.checked || this.#sending;
      });
      accept.addEventListener(
        "click",
        () => void submit("approve", read.checked),
      );
      group.append(
        h("h2", "", "Approve this result?"),
        ...reviewContent(preview, status.roundInputs),
      );
      if (protectedChange)
        group.append(h("label", "", read, " I’ve read the protected files"));
      group.append(h("div", "quick-actions", accept, cancel));
    } else if (status.canApprove) {
      const review = button("Review result", "button primary");
      review.addEventListener("click", () => {
        this.#confirming = true;
        this.#render(workId, signal);
        this.root.querySelector<HTMLElement>("summary, button")?.focus();
      });
      review.disabled = this.#sending;
      group.append(review);
    } else if (preview.protectedFiles.length) {
      group.append(
        h("p", "", "Use a computer to approve changes to protected files."),
      );
    }
    return group;
  }
}
