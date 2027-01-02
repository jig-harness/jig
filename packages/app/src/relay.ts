import { browser } from "@jig/protocol/bindings/browser";
import { AccountCard, ProfileMenu } from "./account.ts";
import { Activity } from "./activity.ts";
import { CommandTokens } from "./command-tokens.ts";
import { CompanySignIn } from "./company-sign-in.ts";
import { ConnectionWord, type Said } from "./connection-word.ts";
import { CredentialVault } from "./credential-vault.ts";
import { CredentialsView } from "./credentials-view.ts";
import { DecisionPresses, discardLegacyPresses } from "./decision-presses.ts";
import {
  DeviceKeep,
  endedBy,
  endKeeping,
  keepingHere,
  refuseKeeping,
} from "./device-keep.ts";
import { isPhone, PHONE_QUERY } from "./device.ts";
import { focusTarget, h, link, notice, setText } from "./dom.ts";
import { EpicView } from "./epic-view.ts";
import { FleetHealth } from "./fleet-health.ts";
import { isSilent } from "./health-model.ts";
import { countText, Frame, QuickLinks, themeControl } from "./frame.ts";
import { isLoading, isPartial } from "./inbox-kinds.ts";
import { itemIsSettled, waitingItems } from "./inbox-pulls.ts";
import { InboxView } from "./inbox-view.ts";
import { MergesTab } from "./inbox-merges.ts";
import { Keyboard, LetterKeys } from "./keyboard.ts";
import { type LiveState, LiveViewer } from "./live-viewer.ts";
import { deviceUnlock } from "./local-unlock.ts";
import { mergeDeadline, mergeStatus } from "./merge-evidence.ts";
import { MergesAsked } from "./merges-asked.ts";
import { SearchPalette } from "./palette.ts";
import { PersonalWrites } from "./personal-write.ts";
import { endSession, ViewerProtocol } from "./protocol.ts";
import { endDevicePush, PushVisits } from "./push-device.ts";
import { PushSettings } from "./push-settings.ts";
import { QueueView } from "./queue-view.ts";
import { ReadyBadge } from "./ready-badge.ts";
import { endedAtAddress } from "./ended-filter.ts";
import {
  createRepoPicker,
  createWorkingSet,
  hiddenNote,
} from "./repo-picker.ts";
import {
  inboxHref,
  relayHref,
  relayRoute,
  type Route,
  type Section,
} from "./routes.ts";
import { SentAnswers } from "./sent-answers.ts";
import { TopicQuestions } from "./topic-questions.ts";
import { TopicTasks } from "./topic-tasks.ts";
import { TopicsView } from "./topics-view.ts";
import { ViewStore } from "./view-store.ts";
import { indexedRecords } from "./view-store-idb.ts";
import { destinations } from "./shortcuts.ts";
import {
  clearDashboardServiceWorkerCache,
  notifyDashboardFeedState,
  registerDashboardServiceWorker,
} from "./sw-register.ts";
import { unaskedWork } from "./unasked-work.ts";
import { onWake } from "./wake.ts";
import { WorkActions } from "./work-actions.ts";
import { WorkDetail } from "./work-detail.ts";
import { WorkList } from "./work-list.ts";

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

const openViewClock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
});

const headings: Record<Section, readonly [title: string, hint: string]> = {
  work: ["All work", "Across your repositories"],
  merge: ["Ready to merge", "Choose a pull request to see what would change."],
  epic: ["Epic progress", "See progress and dependencies for an epic."],
  inbox: ["Inbox", ""],
  topics: ["Topics", "What agents work on for you, and what you decided."],
  queue: [
    "Queue",
    "Queued in the tracker. Dispatch checks eligibility at pickup.",
  ],
  health: ["Health", "Capacity and holds you can see"],
  account: ["Account", ""],
};

/** The most hosts that the Hub's health summary lists. */
const HOSTS_LISTED = 200;

function hostsOnline({ view, authority }: LiveState): string {
  const health = authority?.fleetScope === "all" ? view?.health : undefined;
  // Without the list of hosts, nothing was said of any host.
  if (!health?.hosts) return "";
  const online = health.activeHosts;
  const all = health.hosts.length;
  // The list of a large fleet is cut short, so its length is no total.
  const of =
    online < all && all < HOSTS_LISTED ? `${online} of ${all}` : online;
  const one = Math.max(online, all) === 1;
  return ` · ${of} ${one ? "machine" : "machines"} online`;
}

const KEPT_TEXT =
  "Can’t reach Jig yet. Showing the list this device kept. Retrying automatically.";

/** How much of a first list has come, while it comes. Beside rows from before,
 * the bar's word is enough. */
function progressText(state: LiveState): string | undefined {
  const { progress, confirmedAtMs, phase } = state;
  // A load that stopped reads nothing, however far it came.
  if (!progress || phase !== "catching-up" || confirmedAtMs !== undefined)
    return undefined;
  const { received, total } = progress;
  return total && total > received
    ? `Reading the newest list: ${received} of about ${total}.`
    : `Reading the newest list: ${received} so far.`;
}

/** What a Hub without feeds shows instead, and what is missing. */
function listText({ view }: LiveState): string {
  const { listed = 0, rows } = view ?? {};
  const part =
    rows && rows.size < listed
      ? `Showing the newest ${rows.size} of ${listed} items.`
      : "Showing all open work.";
  return `${part} Updated every few seconds. Search, Merge, Inbox, Queue and Health appear once Jig serves its live feeds.`;
}

const NOTICES_GO_ON =
  "You are signed out. Notices could not be ended on this device. Block them in the browser’s settings for this site.";

/** The item, or the question of a topic, that the way from `prior` to `route`
 * closed. */
function closedOnTheWay(prior: Route, route: Route): string | undefined {
  if (route.section !== prior.section) return undefined;
  if (!route.workId) return prior.workId;
  return route.workId === prior.workId && prior.question && !route.question
    ? `D${prior.question}`
    : undefined;
}

export function mountRelay(root: HTMLElement, given?: LiveViewer): () => void {
  const storage = browserStorage();
  const records = given ? undefined : indexedRecords();
  const signIn = given ? undefined : keepingHere(storage);
  if (!given) discardLegacyPresses(storage);
  const viewer =
    given ??
    new LiveViewer(
      new ViewerProtocol(browser),
      undefined,
      new ViewStore(records, {
        ...(signIn && { signIn }),
        refuse: () => refuseKeeping(storage),
      }),
    );
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const narrow = matchMedia(PHONE_QUERY);
  const activityWide = matchMedia("(min-width: 981px)");
  // Where styles.css puts an item on a page of its own, in the sections that
  // otherwise show it beside its list.
  const ownPage = new Map<Section, MediaQueryList>([
    ["work", matchMedia("(max-width: 1050px)")],
    ["merge", matchMedia("(max-width: 965px)")],
    ["inbox", matchMedia("(max-width: 760px)")],
    ["topics", matchMedia("(max-width: 760px)")],
  ]);
  const vault = new CredentialVault({
    storage,
    unlock: deviceUnlock,
    phone: isPhone,
    address: () => location,
    locks: navigator.locks,
  });
  const writes = new PersonalWrites(viewer, vault);
  const answers = new SentAnswers(viewer);
  const presses =
    signIn &&
    new DecisionPresses(records, () => {
      // Surface a browser that blocks this storage when a press needs it.
      void localStorage;
      return signIn();
    });
  const topics = new TopicQuestions(viewer, presses);
  const tasks = new TopicTasks(viewer);
  const visits = new PushVisits(viewer);
  let push: PushSettings | undefined;
  const endDevice = async () => {
    // Signing out leaves no list of this person's work on the device.
    endKeeping(storage);
    tasks.leave();
    await viewer.forgetDevice(true).catch(() => undefined);
    const ended = await endDevicePush(viewer);
    await push?.recheck();
    return ended;
  };
  const company = new CompanySignIn();
  const session = {
    end: endSession,
    left(noticesEnded: boolean) {
      if (noticesEnded) return location.reload();
      viewer.reauthenticate();
      company.tell(NOTICES_GO_ON);
    },
  };
  const workingSet = createWorkingSet(viewer, () => {
    palette.update(state, true);
    paint();
  });
  const picker = createRepoPicker(workingSet, signal);
  const profile = new ProfileMenu(themeControl(signal), endDevice, session);
  const apple = /Mac|iPhone|iPad/.test(navigator.platform);
  const frame = new Frame(profile.root, apple ? "⌘ K" : "Ctrl K", picker.root);
  const { find } = frame;
  const letters = new LetterKeys(storage);
  /** A Hub without feeds has Work and no other list. */
  const pages = () =>
    Object.values(destinations).filter(
      (page) =>
        state.view?.listed === undefined ||
        page === "work" ||
        page === "account",
    );
  const palette = new SearchPalette(viewer, find, pages, letters, workingSet);
  const skip = link("Skip to main content", "#relay-main", "skip-link");
  const heading = h("span", "");
  const count = h("span", "heading-count");
  const title = h("h1", "", heading, " ", count);
  title.tabIndex = -1;
  const guidance = h("p", "view-hint");
  const hint = h("span", "");
  const gaps = h("span", "checking-text");
  const hidden = hiddenNote(workingSet, title);
  guidance.append(hidden.root, hint, gaps);
  const quick = new QuickLinks();
  const action = h("div", "page-action");
  const epics = link("Epic progress →", "#epic", "epic-entry");
  const allWork = link("← All work", "#work", "epic-entry");
  const condition = h("p", "connection-detail");
  condition.setAttribute("role", "status");
  const conditionText = h("span", "");
  const conditionDiagnostic = h("span", "connection-diagnostic");
  condition.append(conditionText, conditionDiagnostic);
  const asked = new MergesAsked(() => queueMicrotask(paint));
  const detail = new WorkDetail(viewer, new WorkActions(viewer, writes), asked);
  const credentials = new CredentialsView(vault, isPhone);
  const badge = new ReadyBadge();
  const grid = h("div", "view-grid");
  const cover = notice("");
  const main = h(
    "main",
    "app-main",
    allWork,
    h("div", "page-heading", h("div", "", title, guidance), quick.root, action),
    condition,
    company.root,
    cover,
    grid,
    epics,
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
  let route = relayRoute(location.hash);
  let state = viewer.state;
  const word = new ConnectionWord(() => paint());
  let content:
    | { root?: HTMLElement; suspend?(): void; dispose(): void }
    | undefined;
  let workList: WorkList | undefined;
  let refresh: () => void;
  let pickEpic = () => false;
  let inboxPage: InboxView | undefined;
  /** The list under Merges, once a person has opened that tab. */
  let mergesTab: MergesTab | undefined;
  let defaultSelection: string | undefined;
  let pickLabel: string | undefined;
  /** The page's content was painted with rows. */
  let filled = false;
  /** Where the person was in the content when it was covered. */
  let focusBelow: HTMLElement | undefined;
  /** Signed out in another tab, and nobody has come back to this one yet. */
  let left = false;

  /** Beside its list, the first item stands open without a choice. */
  const opensFirst = () => ownPage.get(route.section)?.matches === false;
  const listVisible = () =>
    !route.workId || !ownPage.get(route.section)?.matches;

  function openViewAt(): number | undefined {
    const selector = listVisible()
      ? ":scope > :is(.list-column, .epic-column):not(.inbox-list), .inbox-merges > .list-column"
      : ":scope > .work-detail";
    const value =
      grid.querySelector<HTMLElement>(selector)?.dataset.workConfirmed;
    return value ? Number(value) : undefined;
  }

  grid.addEventListener("jig-work-confirmed", () => queueMicrotask(paint), {
    signal,
  });

  function detailUpdate() {
    if (["topics", "queue", "account"].includes(route.section)) return;
    if (route.section === "inbox" && !mergesTab) return;
    const isTab = mergesTab?.isOpen === true;
    detail.update(
      state,
      mergesTab ? mergesTab.route(route) : route,
      opensFirst() && (!mergesTab || isTab) ? defaultSelection : undefined,
      pickLabel,
    );
  }

  const onPick = (id: string | undefined, label: string | undefined) => {
    if (defaultSelection === id && pickLabel === label) return;
    defaultSelection = id;
    pickLabel = label;
    detailUpdate();
  };

  const inboxSettled = (item: Parameters<typeof itemIsSettled>[0]) =>
    asked.settles(item) || itemIsSettled(item, writes, answers);

  function mountInbox() {
    const view = new InboxView(
      state,
      writes,
      viewer,
      answers,
      topics,
      tasks,
      asked,
    );
    refresh = () => {
      view.update(state, route.workId, opensFirst(), route.tab);
      if (route.workId && view.tab !== (route.tab ?? "all")) {
        const href = inboxHref(view.tab, route.workId);
        history.replaceState(history.state, "", href);
        route = relayRoute(href);
      }
      if (view.tab === "merges")
        mergesTab ??= new MergesTab(
          viewer,
          view,
          detail.root,
          workingSet,
          inboxSettled,
        );
      mergesTab?.update(
        state,
        route.workId,
        opensFirst(),
        listVisible(),
        onPick,
      );
    };
    inboxPage = view;
    content = {
      suspend: () => {
        view.dispose();
        mergesTab?.suspend();
      },
      dispose: () => {
        view.dispose();
        mergesTab?.dispose();
      },
    };
    grid.replaceChildren(view.root, view.detail);
  }

  function mountRecords(section: "work" | "merge" | "epic") {
    if (section === "epic") {
      const graph = new EpicView(viewer, route.epicId);
      refresh = () => graph.updateEpic(state);
      content = graph;
      grid.replaceChildren(graph.root, detail.root);
      return;
    }
    const list = new WorkList(
      viewer,
      section,
      onPick,
      () => {
        route = relayRoute(location.hash);
        paint();
      },
      listVisible(),
      workingSet,
    );
    if (section === "merge") {
      refresh = () =>
        list.update(state, route.workId, opensFirst(), listVisible());
      content = list;
      grid.replaceChildren(list.root, detail.root);
      return;
    }
    workList = list;
    const activity = new Activity(viewer, letters, () => activityWide.matches);
    pickEpic = () => activity.pickEpic();
    refresh = () => {
      activity.update(state, route.workId, listVisible());
      list.update(state, route.workId, opensFirst(), listVisible());
    };
    content = {
      suspend: () => {
        activity.dispose();
        list.suspend();
      },
      dispose: () => {
        activity.dispose();
        list.dispose();
      },
    };
    grid.replaceChildren(activity.root, list.root, detail.root);
  }

  function rebuild() {
    filled = false;
    focusBelow = undefined;
    workList = undefined;
    inboxPage = undefined;
    content?.dispose();
    mergesTab = undefined;
    pickEpic = () => false;
    detail.dispose();
    defaultSelection = undefined;
    pickLabel = undefined;
    action.replaceChildren();
    if (route.section === "queue") {
      const queue = new QueueView(state, workingSet);
      refresh = () => queue.update(state);
      content = { dispose: () => undefined };
      action.append(queue.action);
      grid.replaceChildren(queue.root);
    } else if (route.section === "inbox") {
      mountInbox();
    } else if (route.section === "topics") {
      const view = new TopicsView(state, viewer, topics);
      refresh = () => view.update(state, route, opensFirst());
      content = { root: view.root, dispose: () => view.dispose() };
      grid.replaceChildren(view.root, view.detail);
    } else if (route.section === "health") {
      const fleet = new FleetHealth(viewer, route.hostId);
      refresh = () => fleet.update(state, route.hostId);
      content = fleet;
      action.append(fleet.action);
      grid.replaceChildren(fleet.root, detail.root);
    } else if (route.section === "account") {
      const settings = new PushSettings(viewer);
      push = settings;
      const tokens = new CommandTokens(
        viewer,
        storage,
        globalThis.navigator?.locks,
      );
      const card = new AccountCard(endDevice, session);
      const device = new DeviceKeep(storage, () => viewer.forgetDevice());
      refresh = () => {
        card.update(state);
        settings.update(state);
        credentials.update();
        tokens.update(state);
      };
      content = {
        dispose: () => {
          settings.dispose();
          credentials.clear();
          tokens.dispose();
        },
      };
      grid.replaceChildren(
        card.root,
        h(
          "div",
          "list-column",
          settings.root,
          credentials.root,
          tokens.root,
          device.root,
        ),
      );
    } else mountRecords(route.section);
  }

  /** What waits for a person: every unanswered Inbox item once confirmed, and
   * work that says it needs a decision while the Hub sends no Inbox item for it. */
  function decisions() {
    if (state.kept) return { open: 0, total: 0, at: relayHref("inbox") };
    const waiting = waitingItems(state, inboxSettled);
    const open = waiting.length + topics.count + tasks.count;
    // A review is counted already, with all that its pull request waits for.
    const told = new Set(
      waiting
        .filter(({ category }) => category === "review-ready")
        .map(({ workId }) => workId),
    );
    const others = unaskedWork(state.view, state.authority).decisions.filter(
      ({ workId }) => !told.has(workId),
    );
    return {
      open,
      total: open + others.length,
      at: open
        ? relayHref("inbox")
        : relayHref(others[0] ? "work" : "inbox", others[0]?.workId),
    };
  }

  function badgeAsOfMs(): number | undefined {
    const { view, now } = state;
    if (!view || view.serverTimeMs === undefined) return undefined;
    let asOf = view.serverTimeMs;
    for (const row of view.rows.values()) {
      const deadline = mergeDeadline(row);
      if (deadline !== undefined && deadline <= now && deadline > asOf)
        asOf = deadline;
    }
    return asOf;
  }

  function syncReadyBadge(listed: boolean, ready: number) {
    const auth = state.authority;
    if (!auth || listed) {
      badge.setScope(undefined);
      return;
    }
    badge.setScope(
      `${auth.instanceId}\0${auth.principalId}\0${auth.scopeDigest}`,
    );
    // The first rows of a list still being read say too little.
    if (state.view) {
      if (!isLoading(state)) badge.update(ready, badgeAsOfMs());
    } else if (state.phase === "unavailable") badge.clear(false);
  }

  function paintTop(connection: Said) {
    const { section, workId } = route;
    const { view, phase } = state;
    const listed = view?.listed !== undefined;
    const waiting = decisions();
    const pulls = [...(listed ? [] : (view?.rows.values() ?? []))]
      .map((row) => mergeStatus(row, state.now))
      .filter((status) => status !== undefined);
    const ready = pulls.filter((status) => status === "ready").length;
    syncReadyBadge(listed, ready);
    frame.update({
      section,
      workId,
      connection,
      listed,
      ready,
      decisions: waiting.open,
      decisionsPartial:
        !state.kept && (isPartial(state) || topics.unread || tasks.unread),
      capacityWaiting:
        phase === "live" && (view?.health.capacityWaitUntilMs ?? 0) > state.now,
      hostSilent: phase === "live" && !!view?.health.hosts?.some(isSilent),
    });
    quick.root.hidden = section !== "work" || listed || !view;
    quick.update(
      ready,
      waiting.total,
      waiting.at,
      isPartial(state) || topics.unread || tasks.unread,
    );
    epics.hidden = section !== "work" || listed;
    picker.update(state);
    profile.update(state, section === "account");
    allWork.hidden = section !== "epic" && section !== "account";
    setText(allWork, section === "account" ? "← Back to Work" : "← All work");
    main.dataset.section = section;
    main.toggleAttribute("data-open", workId !== undefined);
    paintHeading(section, ready, pulls.length, waiting.open);
  }

  /** What stands beside the title: ready pull requests on Merge, and in the
   * Inbox what waits, as its tabs and the menu say it. */
  function headingCount(section: Section, ready: number, inbox: number) {
    if (section === "merge") return String(ready);
    if (section !== "inbox" || state.kept) return "";
    const partial = isPartial(state) || topics.unread || tasks.unread;
    if (inbox) return countText(inbox, partial);
    return partial ? "?" : "";
  }

  function paintHeading(
    section: Section,
    ready: number,
    pulls: number,
    inbox: number,
  ) {
    const { view } = state;
    const [all, summary] = headings[section];
    // A figure of Last 24 hours shows some work, which its chip names.
    const day = section === "work" && !!endedAtAddress();
    hidden.update(state);
    if (day || !["work", "merge", "queue"].includes(section))
      hidden.root.hidden = true;
    const isPart = section === "work" && (day || !hidden.root.hidden);
    const name = isPart ? "Work" : all;
    const isEmpty = section === "merge" && !pulls;
    const counted = isEmpty ? "" : headingCount(section, ready, inbox);
    setText(heading, name);
    setText(count, counted);
    // In the Inbox its place is held, so that no number moves the title.
    count.hidden = !counted && section !== "inbox";
    // What is hidden takes the place of what the list would hold.
    const about = hidden.root.hidden ? summary : "";
    setText(hint, about + (section === "work" ? hostsOnline(state) : ""));
    const gap =
      section === "work" || section === "health"
        ? " · Source coverage is partial"
        : " Source coverage is partial.";
    setText(
      gaps,
      section !== "inbox" &&
        section !== "topics" &&
        view?.health.degradedSources.length
        ? gap
        : "",
    );
    guidance.hidden = !guidance.textContent;
  }

  /** What the page says of the connection beside the bar's word. */
  function paintCondition(waits: boolean, shown: boolean, confirmed: boolean) {
    const { view, confirmedAtMs, problem, diagnostic, kept } = state;
    const listed = view?.listed !== undefined;
    // The first pages of a first list are new, only not all of them.
    const old = view !== undefined && confirmedAtMs !== undefined;
    grid.toggleAttribute("data-stale", waits && old && !confirmed);
    // Over rows that are there to read it floats, so that none of them moves.
    condition.toggleAttribute("data-over", !!view && !listed && !confirmed);
    const message = [
      confirmed && "Counts, Inbox and Health are catching up.",
      !confirmed && waits && (kept ? KEPT_TEXT : problem),
      !confirmed && progressText(state),
      listed && listText(state),
      !shown && "This page needs them. Open Work instead.",
    ]
      .filter(Boolean)
      .join(" ");
    const detail = !confirmed && waits ? diagnostic : undefined;
    condition.hidden = !message && detail === undefined;
    setText(conditionText, message);
    conditionDiagnostic.hidden = detail === undefined;
    setText(conditionDiagnostic, detail ?? "");
  }

  /** Hides content whose reader the Hub has still to confirm. It stays as it
   * was underneath, so a reconnect loses neither place nor typed text. */
  function coverContent(covered: boolean, quiet: boolean, shown: boolean) {
    const active = document.activeElement;
    if (covered && active instanceof HTMLElement && grid.contains(active))
      focusBelow = active;
    setText(cover, covered && !quiet ? "Waiting for Jig." : "");
    cover.hidden = !cover.textContent;
    grid.hidden = !shown;
    grid.toggleAttribute("data-covered", covered);
    if (covered) return;
    if (focusBelow?.isConnected && document.activeElement === document.body)
      focusBelow.focus({ preventScroll: true });
    focusBelow = undefined;
  }

  function paint() {
    const { view, phase, confirmedAtMs } = state;
    const at = phase === "catching-up" ? openViewAt() : undefined;
    const connection = word.update({
      phase,
      hasRows: view !== undefined || at !== undefined,
      confirmedAtMs: at ?? confirmedAtMs,
    });
    paintTop(
      at === undefined
        ? connection
        : {
            mark: "quiet",
            text: `View as of ${openViewClock.format(at)}`,
          },
    );
    const shown =
      view?.listed === undefined ||
      route.section === "work" ||
      route.section === "account";
    const covered = filled && !!state.withheld;
    paintCondition(
      !["live", "quiet"].includes(connection.mark),
      shown,
      at !== undefined,
    );
    if (shown && !covered) {
      refresh();
      detailUpdate();
      filled ||= view !== undefined;
    }
    coverContent(covered, connection.mark === "quiet", shown);
    company.update(state, route.section === "account");
  }

  /** Beside its list an item scrolls on its own, and the next starts at its top. */
  function showTop() {
    const panel = grid.querySelector<HTMLElement>(".work-detail");
    if (panel) panel.scrollTop = 0;
  }

  /** Credentials follow the last person and Hub seen, across a reconnect. */
  function bindCredentials() {
    const { authority } = state;
    if (left) writes.bind(undefined);
    else if (authority)
      writes.bind(authority.principalKind === "human" ? authority : undefined);
  }

  const keyboard = new Keyboard(
    {
      grid,
      pages,
      layout: () => {
        const own = ownPage.get(route.section)?.matches;
        return own === false
          ? "split"
          : own && route.workId
            ? "detail"
            : "list";
      },
      preview: (href) => {
        history.replaceState(history.state, "", href);
        route = relayRoute(href);
        paint();
        showTop();
      },
      open: (href) => {
        location.hash = href;
      },
      find: () => {
        if (!find.hidden) palette.open();
      },
      pickEpic: () => pickEpic(),
    },
    letters,
    signal,
  );
  root.replaceChildren(skip, frame.root, main, palette.root, keyboard.root);
  rebuild();
  const unsubscribeVault = vault.subscribe(() => paint());
  const unsubscribeWrites = writes.subscribe(() => paint());
  const unsubscribeAnswers = answers.subscribe(() => paint());
  topics.subscribe(() => paint());
  tasks.subscribe(() => paint());
  const unsubscribe = viewer.subscribe((next) => {
    const prior = state;
    state = next;
    workingSet.sync(next);
    topics.sync(next);
    tasks.sync(next);
    bindCredentials();
    const scopeChanged = next.scopeEpoch !== prior.scopeEpoch;
    if (scopeChanged) {
      badge.setScope(undefined);
      asked.clear();
      palette.clear();
      const clear =
        route.section === "inbox"
          ? inboxHref(route.tab)
          : relayHref(route.section);
      history.replaceState(history.state, "", clear);
      route = relayRoute(clear);
      rebuild();
    }
    syncWorkerAfterState(prior, next, scopeChanged);
    visits.update(next);
    palette.update(
      next,
      prior.dataVersion !== next.dataVersion || prior.phase !== next.phase,
    );
    paint();
  });
  /** Where the focus goes once the address leads from `prior` to `route`. */
  function focusAfter(prior: Route) {
    const opener = focusTarget(closedOnTheWay(prior, route), grid);
    const opened =
      route.workId !== prior.workId || route.question !== prior.question;
    if (opened) showTop();
    if (
      route.section === prior.section &&
      route.tab !== prior.tab &&
      !(route.workId && opened)
    ) {
      // The list changed under the tabs, and the person is still at them.
      inboxPage?.focusTab();
    } else if (route.workId && !opener) {
      const panel = grid.querySelector<HTMLElement>(".work-detail");
      panel?.focus({ preventScroll: true });
      if (narrow.matches || ownPage.get(route.section)?.matches)
        panel?.scrollIntoView({ block: "start" });
    } else if (opener) {
      // Back where the item was opened from, in a list that may be long.
      opener.focus();
    } else if (
      route.section !== "health" ||
      !content?.root?.contains(document.activeElement)
    ) {
      // Choosing a host keeps focus on the filter or card that chose it.
      title.focus({ preventScroll: true });
    }
  }

  window.addEventListener(
    "popstate",
    () => {
      if (relayRoute(location.hash).section !== route.section) return;
      workList?.restoreGroupFromAddress();
      paint();
    },
    { signal },
  );
  window.addEventListener(
    "hashchange",
    () => {
      const prior = route;
      route = relayRoute(location.hash);
      if (route.section !== prior.section || route.epicId !== prior.epicId) {
        rebuild();
        scrollTo(0, 0);
      } else {
        workList?.restoreGroupFromAddress();
      }
      paint();
      focusAfter(prior);
    },
    { signal },
  );
  for (const query of [narrow, activityWide, ...ownPage.values()])
    query.addEventListener("change", paint, { signal });
  let looking = false;
  const pointers = new Set<number>();
  const syncConnection = () => {
    vault.check();
    const visible = document.visibilityState === "visible";
    const returned = visible && !looking;
    if (returned) word.looked();
    looking = visible;
    const offline = navigator.onLine === false;
    viewer.setActive(!left && !offline && visible, {
      offline: !left && offline,
    });
    if (returned && !left && pointers.size === 0) workList?.restoreOnReturn();
  };
  const returned = () => {
    if (document.visibilityState === "visible") left = false;
    syncConnection();
  };
  // A page kept for the back button, or frozen, must hold no plaintext.
  const leave = () => {
    credentials.clear();
    if (content?.suspend) content.suspend();
    else content?.dispose();
    vault.close();
    looking = false;
    viewer.setActive(false);
  };
  const back = () => {
    vault.resume();
    syncConnection();
  };
  const holdOrder = () => workList?.keepCurrentOrder();
  const interaction = { signal, capture: true, passive: true };
  window.addEventListener(
    "pointerdown",
    (event) => {
      pointers.add(event.pointerId);
      holdOrder();
    },
    interaction,
  );
  const releasePointer = (event: PointerEvent) =>
    pointers.delete(event.pointerId);
  window.addEventListener("pointerup", releasePointer, interaction);
  window.addEventListener("pointercancel", releasePointer, interaction);
  for (const event of ["wheel", "keydown", "scroll"] as const)
    window.addEventListener(event, holdOrder, interaction);
  window.addEventListener("online", syncConnection, { signal });
  window.addEventListener("offline", syncConnection, { signal });
  window.addEventListener("pageshow", back, { signal });
  window.addEventListener("pagehide", leave, { signal });
  window.addEventListener(
    "storage",
    (event) => {
      if (event.storageArea !== storage) return;
      vault.storageChanged(event.key);
      if (!endedBy(event.key)) return;
      // Nothing of the person stays here. The gateway may take their session a
      // while longer, so the Hub is asked again only once somebody comes back.
      left = true;
      viewer.setActive(false);
      viewer.reauthenticate();
      void viewer.forgetDevice(true).catch(() => undefined);
    },
    { signal },
  );
  document.addEventListener("visibilitychange", returned, { signal });
  // A touch asks for the newest now, not after the wait that follows a failure.
  const nudge = () => {
    if (state.phase === "offline" || state.phase === "busy") syncConnection();
  };
  window.addEventListener(
    "pointerdown",
    () => {
      if (left) returned();
      else nudge();
    },
    { signal, passive: true },
  );
  window.addEventListener("focus", nudge, { signal });
  window.addEventListener(
    "keydown",
    () => {
      if (left) returned();
    },
    { signal },
  );
  onWake(() => {
    looking = false;
    viewer.setActive(false);
    // A device that wakes is not yet a person who comes back.
    if (!left) syncConnection();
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
    unsubscribeAnswers();
    topics.dispose();
    tasks.dispose();
    workingSet.dispose();
    vault.close();
    badge.dispose();
    company.dispose();
    word.dispose();
    visits.dispose();
    content?.dispose();
    detail.dispose();
    viewer.dispose();
  };
}

function syncWorkerAfterState(
  prior: LiveState,
  next: LiveState,
  scopeChanged: boolean,
): void {
  if (new URLSearchParams(location.search).has("token")) return;
  const dropped = next.phase === "unavailable" && prior.phase !== "unavailable";
  if (scopeChanged || dropped) void clearDashboardServiceWorkerCache();
  notifyDashboardFeedState(prior, next);
}

const root =
  typeof document === "undefined" ? null : document.getElementById("relay");
if (root) {
  registerDashboardServiceWorker();
  mountRelay(root);
}
