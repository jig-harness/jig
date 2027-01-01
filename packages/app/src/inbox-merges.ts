// Scope: the tab Merges of the Inbox: the list of Merge with the pull requests
// of the person who looks, and one of them open beside it.
import type { ViewerInboxItem } from "@jig/protocol/contract";
import { h, setText } from "./dom.ts";
import type { InboxView } from "./inbox-view.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { EVERYTHING, type WorkingSet } from "./repo-picker.ts";
import type { Route } from "./routes.ts";
import { WorkList } from "./work-list.ts";

export type OnPick = (
  id: string | undefined,
  label: string | undefined,
) => void;

export class MergesTab {
  readonly #view: InboxView;
  /** The details of the open pull request, which other pages show too. */
  readonly #detail: HTMLElement;
  readonly #choice: WorkingSet;
  readonly #list: WorkList;
  readonly #covers = h("p", "muted inbox-merges-covers");
  #wasOpen = false;
  #onPick: OnPick = () => undefined;

  constructor(
    viewer: LiveViewer,
    view: InboxView,
    detail: HTMLElement,
    choice: WorkingSet,
    isSettled: (item: ViewerInboxItem) => boolean,
  ) {
    this.#view = view;
    this.#detail = detail;
    this.#choice = choice;
    this.#list = new WorkList(
      viewer,
      "merge",
      (id, label) => this.#onPick(id, label),
      undefined,
      false,
      EVERYTHING,
      { isSettled },
    );
    view.merges.append(this.#covers, this.#list.root);
  }

  get isOpen(): boolean {
    return this.#view.tab === "merges";
  }

  /** What the details take the address for. Under another tab nothing of them
   * is open. */
  route({ workId }: Route): Route {
    return {
      section: "merge",
      tab: "merges",
      ...(this.isOpen && workId ? { workId } : {}),
    };
  }

  update(
    state: LiveState,
    selected: string | undefined,
    opensFirst: boolean,
    visible: boolean,
    onPick: OnPick,
  ): void {
    this.#onPick = onPick;
    const open = this.isOpen;
    if (open && !this.#wasOpen) this.#list.reopenMergeOrder();
    this.#wasOpen = open;
    const [pane, other] = open
      ? [this.#detail, this.#view.detail]
      : [this.#view.detail, this.#detail];
    if (other.isConnected) other.replaceWith(pane);
    const { repos, shown } = this.#choice;
    this.#covers.hidden = shown.length === repos.length;
    setText(
      this.#covers,
      `Merges covers all your repositories. The other pages show ${shown.length} of ${repos.length}.`,
    );
    this.#list.update(
      state,
      this.isOpen ? selected : undefined,
      opensFirst,
      visible && this.isOpen,
    );
  }

  suspend(): void {
    this.#list.suspend();
  }

  dispose(): void {
    this.#list.dispose();
  }
}
