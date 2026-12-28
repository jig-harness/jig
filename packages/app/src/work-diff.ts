import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { WorkDiffPreview } from "@jig/protocol/work-diff";
import { button, h } from "./dom.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";

type File = NonNullable<WorkDiffPreview["files"]>[number];

function hunkLine(line: string): HTMLElement {
  const marker = line.charAt(0);
  return h("span", marker === "+" ? "good" : marker === "-" ? "bad" : "", line);
}

function fileDiff(file: File): HTMLDetailsElement {
  const summary = h(
    "summary",
    "",
    file.oldPath && h("bdi", "", file.oldPath),
    file.oldPath && " → ",
    h("bdi", "", file.path),
  );
  const fileView = h("details", "", summary);
  if (file.binary) summary.append(" · Binary file");
  if (file.hunk) {
    const code = h("code", "");
    for (const [index, line] of file.hunk.split("\n").entries()) {
      if (index > 0) code.append("\n");
      code.append(hunkLine(line));
    }
    const pre = h("pre", "", code);
    pre.dir = "ltr";
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", `Changes to ${file.path}`);
    fileView.append(pre);
  }
  return fileView;
}

export class WorkDiffSection {
  readonly root = h("section", "detail-section work-diff");
  readonly #viewer: LiveViewer;
  readonly #button = button("Show changes", "button subtle");
  readonly #status = h("p", "muted");
  readonly #files = h("div", "");
  #workId: string | undefined;
  #selection = "";
  #rowWithoutComparison: ViewerRowUpdate | undefined;
  #request: AbortController | undefined;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#button.setAttribute("aria-expanded", "false");
    this.root.hidden = true;
    this.#status.hidden = true;
    this.#status.setAttribute("role", "status");
    this.#button.addEventListener("click", () => this.#toggle());
    this.root.append(this.#button, this.#status, this.#files);
  }

  update(state: LiveState, row: ViewerRowUpdate | undefined): void {
    const visible =
      row?.prNumber !== undefined &&
      state.authority?.capabilities.includes("work.read");
    const workId = visible ? row.workId : undefined;
    const target = row?.mergeTarget;
    const key = workId
      ? JSON.stringify([
          workId,
          state.scopeEpoch,
          target?.headSha,
          target?.baseSha,
        ])
      : "";
    // When Work lacks comparison SHAs, a replacement row can represent a
    // different comparison even if the request's evidence revision is fixed.
    const rowWithoutComparison = workId && !target ? row : undefined;
    if (
      key !== this.#selection ||
      rowWithoutComparison !== this.#rowWithoutComparison
    ) {
      this.dispose();
      this.#selection = key;
      this.#rowWithoutComparison = rowWithoutComparison;
    }
    this.#workId = workId;
    this.root.hidden = workId === undefined;
    this.#button.disabled = state.phase !== "live";
  }

  dispose(): void {
    this.#request?.abort();
    this.#request = undefined;
    this.#button.setAttribute("aria-expanded", "false");
    this.#button.textContent = "Show changes";
    this.#message("");
    this.#files.replaceChildren();
  }

  #message(text: string): void {
    this.#status.hidden = !text;
    this.#status.textContent = text;
  }

  #toggle(): void {
    if (this.#request || !this.#workId) return;
    if (this.#button.getAttribute("aria-expanded") === "true") {
      this.dispose();
      return;
    }
    void this.#load(this.#workId);
  }

  async #load(workId: string): Promise<void> {
    const controller = new AbortController();
    this.#request = controller;
    this.#message("Loading changes…");
    try {
      const diff = await this.#viewer.workDiff(workId, controller.signal);
      if (!controller.signal.aborted) this.#render(diff);
    } catch {
      if (!controller.signal.aborted) this.#message("Diff unavailable.");
    } finally {
      if (this.#request === controller) this.#request = undefined;
    }
  }

  #render({ files, truncated }: WorkDiffPreview): void {
    if (!files) {
      this.#message("Diff unavailable.");
      return;
    }
    this.#button.setAttribute("aria-expanded", "true");
    this.#button.textContent = "Hide changes";
    this.#message(
      truncated
        ? "This diff is truncated. Some files or parts of files may be omitted."
        : files.length
          ? ""
          : "No file changes.",
    );
    const sections = files.map(fileDiff);
    const firstHunk = sections.find((section) => section.querySelector("pre"));
    if (firstHunk) firstHunk.open = true;
    this.#files.replaceChildren(...sections);
  }
}
