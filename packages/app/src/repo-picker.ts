// Scope: which repositories Work, Merge, Queue and the search show. The Hub
// keeps each person's choice and this page applies it. Here are the choice, its
// menu in the bar, and the line that says what a narrowed list leaves out.
import type { WorkListFilter } from "@jig/protocol/contract";
import {
  MAX_WORKING_SET_REPOS,
  type WorkingSetRequest,
  type WorkingSetState,
} from "@jig/protocol/working-set";
import { button, h, setText } from "./dom.ts";
import { icon } from "./icons.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { mergeStatus } from "./merge-evidence.ts";
import { workReadReady } from "./open-view.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { visibleRepositories } from "./query.ts";
import { type RepoIcons, repoIcon } from "./repo.ts";

export type WorkingSet = ReturnType<typeof createWorkingSet>;
/** What a list looks at. A list without a menu beside it shows everything. */
export type ListChoice = Pick<
  WorkingSet,
  | "version"
  | "isKnown"
  | "isServed"
  | "isAll"
  | "emptyText"
  | "includes"
  | "within"
>;
export const EVERYTHING: ListChoice = {
  version: 0,
  isKnown: true,
  isServed: false,
  isAll: true,
  emptyText: undefined,
  includes: () => true,
  within: (filter) => filter,
};
/** Null stands for every repository, also those added later. */
type Choice = ReadonlySet<string> | null;

const RETRY_MS = 30_000;
const lower = (repo: string) => repo.toLowerCase();
const count = (repos: number) =>
  `${repos} ${repos === 1 ? "repository" : "repositories"}`;
const refusedWith = (problem: unknown, ...codes: readonly string[]) =>
  problem instanceof ViewerError && codes.includes(problem.code);

export function createWorkingSet(
  viewer: Pick<LiveViewer, "change">,
  onChange: () => void,
) {
  let epoch = -1;
  let repos: readonly string[] = [];
  let status: "unread" | "known" | "unserved" = "unread";
  let retryAtMs: number | undefined = 0;
  let nowMs = 0;
  let kept: Choice = null;
  let revision = 0;
  let chosen: Choice = null;
  /** What a save in flight has yet to bring to the Hub. */
  let next: Choice | undefined;
  let saving = false;
  let version = 0;
  let error = "";
  let call = new AbortController();

  const includes = (repo: string) => !chosen || chosen.has(lower(repo));

  function show(choice: Choice, note = "") {
    if (choice !== chosen) version += 1;
    chosen = choice;
    error = note;
    onChange();
  }

  /** Whether the Hub's answer still counts. */
  async function ask(payload: WorkingSetRequest["payload"]): Promise<boolean> {
    const { signal } = call;
    let answer: WorkingSetState;
    try {
      answer = await viewer.change("working-set", payload, signal);
    } catch (problem) {
      if (signal.aborted) return false;
      throw problem;
    }
    if (signal.aborted) return false;
    kept = answer.repositories && new Set(answer.repositories.map(lower));
    revision = answer.revision;
    return true;
  }

  async function read(note?: string) {
    retryAtMs = undefined;
    try {
      if (!(await ask({}))) return;
      status = "known";
      show(kept, note);
    } catch (problem) {
      // An older Hub has no such route, and it serves people in a browser only.
      if (refusedWith(problem, "not-found", "outside-scope", "csrf-failed")) {
        status = "unserved";
        return show(null);
      }
      status = "known";
      retryAtMs = nowMs + RETRY_MS;
      show(null, "Your choice could not be read, so all are shown.");
    }
  }

  async function save() {
    saving = true;
    try {
      while (next !== undefined) {
        const repositories = next && [...next].sort((a, b) => (a < b ? -1 : 1));
        next = undefined;
        if (!(await ask({ repositories, expectedRevision: revision }))) return;
      }
    } catch (problem) {
      next = undefined;
      if (refusedWith(problem, "stale-revision"))
        void read("Your choice had changed meanwhile. Choose again.");
      else if (refusedWith(problem, "not-found")) {
        status = "unserved";
        show(null);
      } else
        show(kept, diagnostic(problem, "Your choice may not have been saved."));
    }
    saving = false;
  }

  function choose(choice: Choice) {
    if (choice && choice.size > MAX_WORKING_SET_REPOS)
      return show(
        chosen,
        `Choose up to ${MAX_WORKING_SET_REPOS} by name, or all.`,
      );
    next = choice;
    show(choice);
    if (!saving) void save();
  }

  return {
    includes,
    choose,
    get repos() {
      return repos;
    },
    /** Lists wait for this, so that none shows all and then fewer. */
    get isKnown() {
      return epoch >= 0 && (status !== "unread" || repos.length < 2);
    },
    /** Whether the menu in the bar takes the place of each list's own. */
    get isServed() {
      return status !== "unserved";
    },
    get isAll() {
      return chosen === null;
    },
    get shown() {
      return repos.filter(includes);
    },
    get version() {
      return version;
    },
    get error() {
      return error;
    },
    dismiss() {
      if (error) show(chosen);
    },
    toggle(repo: string) {
      const ticked = new Set(repos.filter(includes).map(lower));
      if (!ticked.delete(lower(repo))) ticked.add(lower(repo));
      choose(ticked.size === repos.length ? null : ticked);
    },
    /** The filter within the choice, or undefined where that leaves nothing. */
    within(filter: WorkListFilter): WorkListFilter | undefined {
      if (!chosen) return filter;
      const repoIds = (filter.repoIds ?? repos).filter(includes);
      return repoIds.length ? { ...filter, repoIds } : undefined;
    },
    /** What an empty list says while the choice hides something. */
    get emptyText() {
      const shown = repos.filter(includes).length;
      if (shown === repos.length) return undefined;
      return shown
        ? `Nothing here in the ${count(shown)} shown.`
        : "No repositories chosen.";
    },
    sync(state: LiveState) {
      if (state.scopeEpoch !== epoch) {
        call.abort();
        call = new AbortController();
        epoch = state.scopeEpoch;
        status = "unread";
        repos = [];
        kept = chosen = null;
        next = undefined;
        saving = false;
        error = "";
        retryAtMs = 0;
        version += 1;
      }
      nowMs = state.now;
      if (state.authority) repos = visibleRepositories(state);
      // A connection that comes back asks at once.
      if (retryAtMs && !workReadReady(state)) retryAtMs = 0;
      const isDue = retryAtMs !== undefined && nowMs >= retryAtMs;
      if (isDue && repos.length > 1 && workReadReady(state)) void read();
    },
    dispose: () => call.abort(),
  };
}

/** What the lists leave out, and the way to see it. `focus` takes the focus
 * once the line is gone. */
export function hiddenNote(ws: WorkingSet, focus: HTMLElement) {
  const text = h("span", "");
  const all = button("Show all", "hidden-note-all");
  all.addEventListener("click", () => {
    ws.choose(null);
    focus.focus();
  });
  const root = h("span", "hidden-note", text, " ", all);
  root.hidden = true;
  return {
    root,
    update({ view, now }: LiveState) {
      const hidden = ws.repos.length - ws.shown.length;
      root.hidden = hidden === 0;
      if (!hidden) return;
      const ready = [...(view?.rows.values() ?? [])].filter(
        (row) => !ws.includes(row.repoId) && mergeStatus(row, now) === "ready",
      ).length;
      setText(
        text,
        `${count(hidden)} hidden${ready ? `, ${ready} ready to merge there` : ""}.`,
      );
    },
  };
}

function pickerRow(ws: WorkingSet, repo: string, icons?: RepoIcons) {
  const box = h("input");
  box.type = "checkbox";
  box.value = repo;
  box.setAttribute("aria-label", repo);
  box.addEventListener("change", () => ws.toggle(repo));
  const at = repo.indexOf("/") + 1;
  const name = h(
    "span",
    "repo-picker-name",
    h("strong", "", repo.slice(at)),
    h("small", "", repo.slice(0, Math.max(0, at - 1))),
  );
  const line = h("li", "", h("label", "", box, repoIcon(repo, icons), name));
  return { repo, box, line };
}

/** The menu in the bar. With one repository there is nothing to choose. */
export function createRepoPicker(ws: WorkingSet, signal: AbortSignal) {
  const label = h("span", "");
  const trigger = button("", "repo-picker-open");
  trigger.append(label, icon("down", 14));
  trigger.setAttribute("aria-haspopup", "dialog");
  // For a screen reader: the button above already shows it.
  const told = h("span", "sr-only");
  told.setAttribute("role", "status");
  const title = h("strong", "", "Repositories", told);
  const find = h("input");
  find.type = "search";
  find.placeholder = "Find a repository";
  find.setAttribute("aria-label", find.placeholder);
  const all = button("All");
  const none = button("None");
  const list = h("ul", "");
  const foot = h("p", "");
  const menu = h("div", "repo-picker-menu", title, find, all, none, list, foot);
  menu.tabIndex = -1;
  menu.setAttribute("role", "dialog");
  menu.setAttribute("aria-label", "Choose repositories");
  // In the menu while that is open, and below the button when it is closed.
  const error = h("p", "form-error repo-picker-error");
  error.setAttribute("role", "alert");
  const root = h("div", "repo-picker", trigger, menu);
  root.hidden = true;
  menu.hidden = true;
  let rows: ReturnType<typeof pickerRow>[] = [];
  let drawn: readonly unknown[] = [];

  function paint() {
    const { repos, shown } = ws;
    const text = ws.isAll
      ? `All ${repos.length}`
      : `${shown.length} of ${repos.length}`;
    setText(label, `${text} repos`);
    setText(told, `${text} shown`);
    const used = [all, none].find((it) => it === document.activeElement);
    all.disabled = ws.isAll;
    none.disabled = !shown.length;
    // A button that switches off would let the focus fall out of the menu.
    if (used?.disabled) menu.focus();
    find.hidden = repos.length < 6;
    for (const { repo, box, line } of rows) {
      box.checked = ws.includes(repo);
      line.hidden = !lower(repo).includes(lower(find.value.trim()));
    }
    setText(
      foot,
      `${ws.isAll ? "New repositories show by themselves." : "New repositories stay hidden until you tick them."} Inbox, Health, epics and notifications always cover all.`,
    );
    setText(error, ws.error);
    error.hidden = !ws.error;
  }
  function open(shown: boolean) {
    menu.hidden = !shown;
    if (shown) foot.before(error);
    else root.append(error);
    trigger.setAttribute("aria-expanded", String(shown));
    find.value = "";
    paint();
    if (shown) (find.hidden ? menu : find).focus();
  }
  function leave() {
    if (!menu.hidden) open(false);
    ws.dismiss();
  }

  open(false);
  trigger.addEventListener("click", () => open(menu.hidden !== false));
  all.addEventListener("click", () => ws.choose(null));
  none.addEventListener("click", () => ws.choose(new Set()));
  find.addEventListener("input", paint);
  root.addEventListener("focusout", ({ relatedTarget }) => {
    if (relatedTarget && !root.contains(relatedTarget as Node)) leave();
  });
  root.addEventListener("keydown", (event) => {
    if (menu.hidden || event.isComposing) return;
    // The page's own letter shortcuts rest while the menu is open.
    if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
    if (event.key !== "Escape") return;
    event.preventDefault();
    leave();
    trigger.focus();
  });
  document.addEventListener(
    "pointerdown",
    ({ target }) => {
      if (!root.contains(target as Node)) leave();
    },
    { signal },
  );

  return {
    root,
    update({ view, withheld }: LiveState) {
      const { repos } = ws;
      root.hidden =
        repos.length < 2 ||
        !ws.isKnown ||
        !ws.isServed ||
        view?.listed !== undefined;
      // The Hub has still to confirm who reads these names.
      trigger.disabled = !!withheld;
      trigger.title = withheld ? "Waiting for Jig." : "";
      if ((root.hidden || withheld) && !menu.hidden) open(false);
      const icons = view?.repoIcons;
      if (repos.join() !== drawn[0] || icons !== drawn[1]) {
        drawn = [repos.join(), icons];
        const at = rows.find(({ box }) => box === document.activeElement)?.repo;
        rows = repos.map((repo) => pickerRow(ws, repo, icons));
        list.replaceChildren(...rows.map(({ line }) => line));
        if (at && !menu.hidden)
          (rows.find(({ repo }) => repo === at)?.box ?? menu).focus();
      }
      paint();
    },
  };
}
