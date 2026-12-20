import { browser } from "@jig/protocol/bindings/browser";
import { CommandTokens } from "./command-tokens.ts";
import { CredentialVault } from "./credential-vault.ts";
import { CredentialsView } from "./credentials-view.ts";
import { isPhone, PHONE_QUERY } from "./device.ts";
import { button, choice, h, link, timestamp } from "./dom.ts";
import { EpicView } from "./epic-view.ts";
import { FleetHealth } from "./fleet-health.ts";
import { InboxView } from "./inbox-view.ts";
import { type LiveState, LiveViewer } from "./live-viewer.ts";
import { deviceUnlock } from "./local-unlock.ts";
import { SearchPalette } from "./palette.ts";
import { PersonalWrites } from "./personal-write.ts";
import { ViewerProtocol } from "./protocol.ts";
import { relayHref, relayRoute, type Section } from "./routes.ts";
import { onWake } from "./wake.ts";
import { WorkActions } from "./work-actions.ts";
import { WorkDetail } from "./work-detail.ts";
import { WorkList } from "./work-list.ts";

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
  busy: "Hub busy",
  offline: "Offline",
  unavailable: "Access unavailable",
};

function current(linkNode: HTMLAnchorElement, selected: boolean): void {
  if (selected) linkNode.setAttribute("aria-current", "page");
  else linkNode.removeAttribute("aria-current");
}

/** This origin's storage, or one that keeps nothing where the browser blocks it. */
function browserStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  try {
    return localStorage;
  } catch {
    return {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
    };
  }
}

const headings: Record<Section, readonly [title: string, hint: string]> = {
  work: ["Work", "Issues and pull requests across your repositories."],
  merge: ["Merge", "Pull requests with current or pending merge evidence."],
  epic: ["Epic progress", "See progress and dependencies for an epic."],
  inbox: ["Inbox", "Answer as yourself. Nothing is sent until you confirm it."],
  health: [
    "Fleet Health",
    "Capacity, usage and holds on the hosts you can see.",
  ],
  account: ["Account", "The accounts Relay acts with from this browser."],
};

/** Rows that nobody confirms now are kept to read, and say how old they are. */
function staleText({ current, view, confirmedAtMs }: LiveState) {
  return view && !current && confirmedAtMs !== undefined
    ? `What you see is from ${timestamp(confirmedAtMs).textContent} and may have changed.`
    : undefined;
}

/** What a Hub without feeds shows instead, and what is missing. */
function listText({ view }: LiveState): string {
  const { listed = 0, rows } = view ?? {};
  const part =
    rows && rows.size < listed
      ? `Showing the newest ${rows.size} of ${listed} items.`
      : "Showing all open work.";
  return `${part} Updated every few seconds. Search, Merge, Inbox and Health appear once this Hub serves its live feeds.`;
}

function mountRelay(
  root: HTMLElement,
  viewer = new LiveViewer(new ViewerProtocol(browser)),
): () => void {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const narrow = matchMedia(PHONE_QUERY);
  const storage = browserStorage();
  const vault = new CredentialVault({
    storage,
    unlock: deviceUnlock,
    phone: isPhone,
    address: () => location,
  });
  const writes = new PersonalWrites(viewer, vault);
  const brand = link("", "#work", "brand");
  brand.setAttribute("aria-label", "Jig Relay home");
  const mark = h("span", "brand-mark", h("i"), h("i"), h("i"), h("i"));
  mark.setAttribute("aria-hidden", "true");
  brand.append(mark, h("span", "", "Jig"));
  const work = link("Work", "#work");
  const merge = link("Merge", "#merge");
  const health = link("Health", "#health");
  const inbox = link("Inbox", "#inbox");
  const account = link("Account", "#account");
  const nav = h("nav", "relay-nav", work, merge, health, inbox, account);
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
  const skip = link("Skip to main content", "#relay-main", "skip-link");
  const title = h("h1");
  title.tabIndex = -1;
  const guidance = h("p", "view-hint");
  const queue = link("Work queue", "#work");
  const epic = link("Epic progress", "#epic");
  const sub = h("nav", "view-tabs", queue, epic);
  sub.setAttribute("aria-label", "Work views");
  const condition = h("p", "connection-detail");
  condition.setAttribute("role", "status");
  const detail = new WorkDetail(viewer, new WorkActions(viewer, writes));
  const credentials = new CredentialsView(vault, isPhone);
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
  let content: { root?: HTMLElement; dispose(): void } | undefined;
  let refresh: () => void;
  let defaultSelection: string | undefined;
  let autoSelect = route.section === "merge" && !route.workId;

  function detailUpdate() {
    if (route.section === "inbox" || route.section === "account") return;
    const fallback =
      route.section === "merge" && autoSelect && !narrow.matches
        ? defaultSelection
        : undefined;
    detail.update(state, route, fallback);
  }

  function mountRecords(section: "work" | "merge" | "epic") {
    if (section === "epic") {
      const graph = new EpicView(viewer, route.epicId);
      refresh = () => graph.updateEpic(state);
      content = graph;
      grid.replaceChildren(graph.root, detail.root);
      return;
    }
    const list = new WorkList(viewer, section, (id) => {
      if (defaultSelection === id) return;
      defaultSelection = id;
      detailUpdate();
    });
    refresh = () => list.update(state, route.workId);
    content = list;
    grid.replaceChildren(list.root, detail.root);
  }

  function rebuild() {
    content?.dispose();
    detail.dispose();
    defaultSelection = undefined;
    if (route.section === "inbox") {
      const view = new InboxView(state, writes);
      refresh = () => view.update(state, route.workId);
      content = view;
      grid.replaceChildren(view.root, view.detail);
    } else if (route.section === "health") {
      const fleet = new FleetHealth(viewer, route.hostId);
      refresh = () => fleet.update(state, route.hostId);
      content = fleet;
      grid.replaceChildren(fleet.root, detail.root);
    } else if (route.section === "account") {
      const tokens = new CommandTokens(
        viewer,
        storage,
        globalThis.navigator?.locks,
      );
      refresh = () => {
        credentials.update();
        tokens.update(state);
      };
      content = {
        dispose: () => {
          credentials.clear();
          tokens.dispose();
        },
      };
      grid.replaceChildren(
        h("div", "list-column", credentials.root, tokens.root),
      );
    } else mountRecords(route.section);
  }

  function paintNavigation() {
    const { section, workId } = route;
    const listed = state.view?.listed !== undefined;
    for (const node of [merge, health, inbox, find]) node.hidden = listed;
    const inWork = section === "work" || section === "epic";
    current(work, inWork);
    current(merge, section === "merge");
    current(health, section === "health");
    current(inbox, section === "inbox");
    current(account, section === "account");
    current(queue, section === "work");
    current(epic, section === "epic");
    const record = inWork || section === "merge" ? workId : undefined;
    work.href = relayHref("work", record);
    merge.href = relayHref("merge", record);
    const waiting = [...(state.view?.inbox.values() ?? [])].filter(
      (item) =>
        item.category === "needs-decision" &&
        writes.outcome(writes.answerSubject(item))?.state !== "sent",
    ).length;
    const label = waiting ? `Inbox (${waiting})` : "Inbox";
    if (inbox.textContent !== label) inbox.textContent = label;
    const [name, summary] = headings[section];
    if (title.textContent !== name) title.textContent = name;
    sub.hidden = !inWork || listed;
    if (guidance.textContent !== summary) guidance.textContent = summary;
  }

  function paint() {
    paintNavigation();
    const nextPhase = phaseText[state.phase];
    if (phase.textContent !== nextPhase) phase.textContent = nextPhase;
    phase.dataset.phase = state.phase;
    const sourceCount = state.view?.health.degradedSources.length ?? 0;
    const activeHosts =
      state.authority?.fleetScope === "all"
        ? state.view?.health.activeHosts
        : undefined;
    const listed = state.view?.listed;
    const shown =
      listed === undefined ||
      route.section === "work" ||
      route.section === "account";
    grid.hidden = !shown;
    const stale = staleText(state);
    grid.toggleAttribute("data-stale", stale !== undefined);
    const message = [
      state.problem,
      stale,
      listed === undefined ? undefined : listText(state),
      shown ? undefined : "This page needs them. Open Work instead.",
      sourceCount ? "Source coverage is partial." : undefined,
      activeHosts === undefined
        ? undefined
        : `${activeHosts} ${activeHosts === 1 ? "host" : "hosts"} online.`,
    ]
      .filter(Boolean)
      .join(" ");
    condition.hidden = !message;
    if (condition.textContent !== message) condition.textContent = message;
    if (!shown) return;
    refresh();
    detailUpdate();
  }

  /** Credentials follow the last person and Hub seen, across a reconnect. */
  function bindCredentials() {
    const { authority } = state;
    if (authority)
      writes.bind(authority.principalKind === "human" ? authority : undefined);
  }

  rebuild();
  const unsubscribeVault = vault.subscribe(() => paint());
  const unsubscribeWrites = writes.subscribe(() => paint());
  const unsubscribe = viewer.subscribe((next) => {
    const prior = state;
    state = next;
    bindCredentials();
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
        const panel = grid.querySelector<HTMLElement>(".work-detail");
        panel?.focus({ preventScroll: true });
        if (narrow.matches) panel?.scrollIntoView({ block: "start" });
      } else if (
        route.section !== "health" ||
        !content?.root?.contains(document.activeElement)
      ) {
        // Choosing a host keeps focus on the filter or card that chose it.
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
        event.key.toLowerCase() === "k" &&
        !find.hidden
      ) {
        event.preventDefault();
        palette.open();
      }
    },
    { signal },
  );
  narrow.addEventListener("change", detailUpdate, { signal });
  const syncConnection = () => {
    vault.check();
    viewer.setActive(
      navigator.onLine && document.visibilityState === "visible",
    );
  };
  // A page kept for the back button, or frozen, must hold no plaintext.
  const leave = () => {
    credentials.clear();
    content?.dispose();
    vault.close();
    viewer.setActive(false);
  };
  const back = () => {
    vault.resume();
    syncConnection();
  };
  window.addEventListener("online", syncConnection, { signal });
  window.addEventListener("offline", syncConnection, { signal });
  window.addEventListener("pageshow", back, { signal });
  window.addEventListener("pagehide", leave, { signal });
  window.addEventListener(
    "storage",
    (event) => {
      if (event.storageArea === storage) vault.storageChanged(event.key);
    },
    { signal },
  );
  document.addEventListener("visibilitychange", syncConnection, { signal });
  onWake(() => {
    viewer.setActive(false);
    syncConnection();
  }, signal);
  document.addEventListener("freeze", leave, { signal });
  document.addEventListener("resume", back, { signal });
  syncConnection();
  return () => {
    lifetime.abort();
    palette.clear();
    unsubscribe();
    unsubscribeVault();
    unsubscribeWrites();
    vault.close();
    content?.dispose();
    detail.dispose();
    viewer.dispose();
  };
}

const root = document.getElementById("relay");
if (root) mountRelay(root);
