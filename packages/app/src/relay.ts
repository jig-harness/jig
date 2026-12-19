import { browser } from "@jig/protocol/bindings/browser";
import { button, choice, h, link } from "./dom.ts";
import { EpicView } from "./epic-view.ts";
import { type LiveState, LiveViewer } from "./live-viewer.ts";
import { SearchPalette } from "./palette.ts";
import { ViewerProtocol } from "./protocol.ts";
import { relayHref, relayRoute } from "./routes.ts";
import { WorkDetail } from "./work-detail.ts";
import { WorkList } from "./work-list.ts";

const phone = "(max-width: 760px), (pointer: coarse) and (hover: none)";

function themeControl(signal: AbortSignal): HTMLElement {
  const control = h(
    "select",
    "",
    choice("system", "System"),
    choice("light", "Light"),
    choice("dark", "Dark"),
  );
  control.setAttribute("aria-label", "Theme");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const url = new URL(location.href);
  let saved: string | null = null;
  try {
    saved = localStorage.getItem("jig-theme");
  } catch {
    control.title = "Theme storage unavailable. Changes apply to this visit.";
  }
  const value = url.searchParams.get("theme") ?? saved;
  control.value = value === "dark" || value === "light" ? value : "system";
  const apply = () => {
    document.documentElement.dataset.theme =
      control.value === "system"
        ? scheme.matches
          ? "dark"
          : "light"
        : control.value;
  };
  control.addEventListener(
    "change",
    () => {
      apply();
      const current = new URL(location.href);
      current.searchParams.delete("theme");
      history.replaceState(history.state, "", current);
      try {
        localStorage.setItem("jig-theme", control.value);
      } catch {
        control.title = "Theme could only be saved for this visit.";
      }
    },
    { signal },
  );
  scheme.addEventListener("change", apply, { signal });
  apply();
  return h("label", "theme-control", h("span", "", "Theme"), control);
}

const phaseText: Record<LiveState["phase"], string> = {
  connecting: "Connecting",
  "catching-up": "Syncing",
  live: "Live",
  offline: "Offline",
  unavailable: "Access unavailable",
};

function current(linkNode: HTMLAnchorElement, selected: boolean): void {
  if (selected) linkNode.setAttribute("aria-current", "page");
  else linkNode.removeAttribute("aria-current");
}

function mountRelay(
  root: HTMLElement,
  viewer = new LiveViewer(new ViewerProtocol(browser)),
): () => void {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const narrow = matchMedia(phone);
  const brand = link("", "#work", "brand");
  brand.setAttribute("aria-label", "Jig Relay home");
  const mark = h("span", "brand-mark", h("i"), h("i"), h("i"), h("i"));
  mark.setAttribute("aria-hidden", "true");
  brand.append(mark, h("span", "", "Jig"));
  const work = link("Work", "#work");
  const merge = link("Merge", "#merge");
  const nav = h("nav", "relay-nav", work, merge);
  nav.setAttribute("aria-label", "Relay");
  const find = button("Search", "button search-button");
  const platform = /Mac|iPhone|iPad/.test(navigator.platform);
  const shortcut = h("kbd", "", platform ? "⌘ K" : "Ctrl K");
  shortcut.setAttribute("aria-hidden", "true");
  find.append(shortcut);
  find.setAttribute("aria-keyshortcuts", "Control+k Meta+k");
  const palette = new SearchPalette(viewer, find);
  const phase = h("span", "connection");
  phase.setAttribute("role", "status");
  const header = h(
    "header",
    "app-bar",
    h(
      "div",
      "app-strip",
      brand,
      nav,
      h("div", "app-controls", phase, find, themeControl(signal)),
    ),
  );
  const skip = link("Skip to work", "#relay-main", "skip-link");
  const title = h("h1");
  title.tabIndex = -1;
  const guidance = h("p", "view-hint");
  const queue = link("Work queue", "#work");
  const epic = link("Epic progress", "#epic");
  const sub = h("nav", "view-tabs", queue, epic);
  sub.setAttribute("aria-label", "Work views");
  const condition = h("p", "connection-detail");
  condition.setAttribute("role", "status");
  const detail = new WorkDetail(viewer);
  const grid = h("div", "view-grid");
  const main = h(
    "main",
    "app-main",
    h("div", "page-heading", title, guidance),
    sub,
    condition,
    grid,
  );
  main.id = "relay-main";
  main.tabIndex = -1;
  skip.addEventListener(
    "click",
    (event) => {
      event.preventDefault();
      main.focus();
    },
    { signal },
  );
  root.replaceChildren(skip, header, main, palette.root);
  let route = relayRoute(location.hash);
  let state = viewer.state;
  let content: WorkList | EpicView | undefined;
  let refresh: () => void;
  let defaultSelection: string | undefined;
  let autoSelect = route.section === "merge" && !route.workId;

  function detailUpdate() {
    const fallback =
      route.section === "merge" && autoSelect && !narrow.matches
        ? defaultSelection
        : undefined;
    detail.update(state, route, fallback);
  }

  function rebuild() {
    content?.dispose();
    defaultSelection = undefined;
    if (route.section === "epic") {
      const graph = new EpicView(viewer, route.epicId);
      refresh = () => graph.updateEpic(state);
      content = graph;
    } else {
      const list = new WorkList(viewer, route.section, (id) => {
        if (defaultSelection === id) return;
        defaultSelection = id;
        detailUpdate();
      });
      refresh = () => list.update(state, route.workId);
      content = list;
    }
    grid.replaceChildren(content.root, detail.root);
  }

  function paintNavigation() {
    current(work, route.section !== "merge");
    current(merge, route.section === "merge");
    current(queue, route.section === "work");
    current(epic, route.section === "epic");
    work.href = relayHref("work", route.workId);
    merge.href = relayHref("merge", route.workId);
    const name =
      route.section === "epic"
        ? "Epic progress"
        : route.section === "work"
          ? "Work"
          : "Merge";
    if (title.textContent !== name) title.textContent = name;
    sub.hidden = route.section === "merge";
    const summary =
      route.section === "work"
        ? "Issues and pull requests across your repositories."
        : route.section === "merge"
          ? "Pull requests with current or pending merge evidence."
          : "See progress and dependencies for an epic.";
    if (guidance.textContent !== summary) guidance.textContent = summary;
  }

  function paint() {
    paintNavigation();
    const nextPhase = phaseText[state.phase];
    if (phase.textContent !== nextPhase) phase.textContent = nextPhase;
    phase.dataset.phase = state.phase;
    const sourceCount = state.view?.health.degradedSources.length ?? 0;
    const health =
      state.authority?.fleetScope === "all"
        ? state.view?.health.activeHosts
        : undefined;
    const message = [
      state.problem,
      sourceCount ? "Source coverage is partial." : undefined,
      health === undefined
        ? undefined
        : `${health} ${health === 1 ? "host" : "hosts"} online.`,
    ]
      .filter(Boolean)
      .join(" ");
    condition.hidden = !message;
    if (condition.textContent !== message) condition.textContent = message;
    refresh();
    detailUpdate();
  }

  rebuild();
  const unsubscribe = viewer.subscribe((next) => {
    const prior = state;
    state = next;
    if (next.scopeEpoch !== prior.scopeEpoch) {
      palette.clear();
      const clear = relayHref(route.section);
      history.replaceState(history.state, "", clear);
      route = relayRoute(clear);
      autoSelect = false;
      rebuild();
    }
    palette.update(
      next,
      prior.dataVersion !== next.dataVersion || prior.phase !== next.phase,
    );
    paint();
  });
  window.addEventListener(
    "hashchange",
    () => {
      const prior = route;
      route = relayRoute(location.hash);
      if (route.section !== prior.section || route.epicId !== prior.epicId) {
        autoSelect = route.section === "merge" && !route.workId;
        rebuild();
      } else if (prior.workId && !route.workId) autoSelect = false;
      paint();
      if (route.workId) {
        detail.root.focus({ preventScroll: true });
        if (narrow.matches) detail.root.scrollIntoView({ block: "start" });
      } else {
        title.focus({ preventScroll: true });
      }
    },
    { signal },
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        palette.open();
      }
    },
    { signal },
  );
  narrow.addEventListener("change", detailUpdate, { signal });
  const syncConnection = () =>
    viewer.setActive(
      navigator.onLine && document.visibilityState === "visible",
    );
  window.addEventListener("online", syncConnection, { signal });
  window.addEventListener("offline", syncConnection, { signal });
  window.addEventListener("pageshow", syncConnection, { signal });
  window.addEventListener("pagehide", () => viewer.setActive(false), {
    signal,
  });
  document.addEventListener("visibilitychange", syncConnection, { signal });
  document.addEventListener("freeze", () => viewer.setActive(false), {
    signal,
  });
  document.addEventListener("resume", syncConnection, { signal });
  syncConnection();
  return () => {
    lifetime.abort();
    palette.clear();
    unsubscribe();
    content?.dispose();
    detail.dispose();
    viewer.dispose();
  };
}

const root = document.getElementById("relay");
if (root) mountRelay(root);
