import type {
  HostCapacityEntry,
  HostCapacityReply,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import { button, choice, h, notice, replaceWithFocus, words } from "./dom.ts";
import {
  age,
  emptyHolds,
  fleetTotals,
  holdRefreshDue,
  holdTiming,
  nextHoldDeadline,
  reported,
  tallyText,
  tokenFields,
} from "./health-model.ts";
import { type Fact, facts, hostCard, slotMeter } from "./host-card.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";
import { hostFilterable, hostInScope, KeysetPages } from "./query.ts";
import { hostHref } from "./routes.ts";

type CapacityPage = HostCapacityReply["payload"];

// The largest page the contract allows, and as many hosts as the feed's health
// summary can carry, so one page covers the fleet the feed describes.
const pageLimit = 200;
const repaintMs = 30_000;
// A busy feed can change its health summary every second.
const changeGapMs = 5_000;
// A host filter follows pages until it finds the host; bound the traversal.
const lookupPages = 20;
const unavailable = "Host capacity unavailable.";
const healthUnavailable = "Fleet health unavailable.";
const incompleteLookup =
  "Host lookup incomplete; the host was not found in the pages read.";
const restarted = "The host list restarted from its first page.";

interface HostLookup {
  readonly hostId: string;
  cursor: string | undefined;
  readonly seen: Set<string>;
}

function readsHealth(state: LiveState): boolean {
  return !!state.authority?.capabilities.some(
    (name) => name === "health.read" || name === "fleet.read",
  );
}

function readsHosts(state: LiveState): boolean {
  return readsHealth(state) && state.authority?.fleetScope !== "none";
}

function card(title: string, ...children: (Node | false)[]): HTMLElement {
  return h("section", "health-card", h("h2", "", title), ...children);
}

function holdsCard(
  health: ViewerHealthSummary,
  now: number,
  live: boolean,
): HTMLElement {
  const evidence = health.hubCircuitBreakers;
  if (!evidence?.holds.length)
    return card("Hub holds", h("p", "muted", emptyHolds(evidence, live)));
  const list = h("ul", "health-list");
  for (const hold of evidence.holds) {
    const timing = holdTiming(hold, now, live);
    list.append(
      h(
        "li",
        "",
        h("span", "mono", hold.scopeId),
        ` · ${words(hold.cause)} · Held for ${age(hold.heldSinceAtMs, now)}`,
        h("p", timing.stale ? "checking-text" : "muted", timing.text),
      ),
    );
  }
  return card(
    "Hub holds",
    list,
    !evidence.complete && h("p", "checking-text", "More holds may be active."),
  );
}

// The contract requires both fields below, so a viewer without `health.read`
// receives an empty list and a zero that establish nothing.
function sourcesCard(health: ViewerHealthSummary, known: boolean) {
  return card(
    "Degraded sources",
    health.degradedSources.length
      ? h(
          "ul",
          "health-list",
          ...health.degradedSources.map((source) =>
            h("li", "mono checking-text", source),
          ),
        )
      : h(
          "p",
          "muted",
          known ? "No degraded sources reported." : "Source health unknown.",
        ),
  );
}

function effectsCard(health: ViewerHealthSummary, known: boolean) {
  const total = health.escalatedEffects;
  return card(
    "Escalated effects",
    h(
      "p",
      `health-figure${total ? " checking-text" : ""}`,
      total || known ? reported(total) : "Unknown",
    ),
    h("p", "muted", "Effects whose outcome needs a person to settle."),
  );
}

function totalsCards(
  hosts: readonly HostCapacityEntry[],
  complete: boolean,
  current: boolean,
): HTMLElement[] {
  const totals = fleetTotals(hosts);
  const coverage = complete
    ? `Across ${reported(totals.hosts)} hosts`
    : "Covers only the hosts listed below";
  const counted = totals.hosts - totals.excluded;
  return [
    card(
      "Fleet capacity",
      h(
        "p",
        "health-figure",
        counted
          ? `${reported(totals.usedSlots)} / ${reported(totals.totalSlots)}`
          : "Unknown",
      ),
      h(
        "p",
        "muted",
        current ? "Slots in use" : "Slots in use, partly from an older report",
      ),
      counted > 0 && slotMeter(totals.usedSlots, totals.totalSlots),
      h(
        "p",
        "muted",
        totals.excluded
          ? `${coverage}. ${reported(totals.excluded)} offline, quarantined or revoked left out.`
          : `${coverage}.`,
      ),
    ),
    card(
      "Tokens over 24 hours",
      facts(
        ...tokenFields.map(
          ([field, label]): Fact => [
            label,
            tallyText(totals.tokens[field], totals.hosts),
          ],
        ),
      ),
      h("p", "muted", `${coverage}, through each host's last report.`),
    ),
  ];
}

export class FleetHealth {
  readonly root: HTMLElement;
  readonly #viewer: LiveViewer;
  readonly #summary = h("div", "health-summary");
  readonly #notice = notice("");
  readonly #hosts = h("div", "results-panel");
  readonly #picker = h("select");
  readonly #filter: HTMLElement;
  readonly #position = h("p", "list-summary");
  readonly #back = button("Previous");
  readonly #next = button("Next");
  readonly #navigation: HTMLElement;
  readonly #pages = new KeysetPages();
  #state: LiveState;
  #hostId: string | undefined;
  #page: CapacityPage | undefined;
  /** The cursor `#page` was read with: none for the list's first page. */
  #pageCursor: string | undefined;
  #signal: AbortController | undefined;
  #message: string | undefined;
  #restart: string | undefined;
  #needsRefresh = true;
  /** The feed changed in a way the listed page may not show yet. */
  #behind = false;
  #disconnected = false;
  /** The feed's last word on hosts it dropped while they were listed. */
  #dropped = new Map<string, { host: HostCapacityEntry; read: number }>();
  /** Counts capacity reads, so a drop can be told from one seen mid-read. */
  #reads = 0;
  #healthSignal: AbortController | undefined;
  #healthRetryAt = 0;
  #healthProblem: string | undefined;
  #lookup: HostLookup | undefined;
  #retryAt = 0;
  #readAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(viewer: LiveViewer, hostId?: string) {
    this.#viewer = viewer;
    this.#state = viewer.state;
    this.#hostId = hostId;
    // An earlier view's refused read still holds this one back.
    if (viewer.capacityFrom > viewer.state.now) this.#message = unavailable;
    this.#hosts.tabIndex = -1;
    this.#notice.setAttribute("role", "status");
    this.#filter = h(
      "label",
      "facet-field host-filter",
      h("span", "", "Host"),
      this.#picker,
    );
    this.#picker.addEventListener("change", () => {
      location.hash = hostHref(this.#picker.value || undefined);
    });
    this.#position.setAttribute("role", "status");
    this.#navigation = h(
      "nav",
      "pagination",
      this.#back,
      this.#position,
      this.#next,
    );
    this.#navigation.setAttribute("aria-label", "Host pages");
    this.#back.addEventListener("click", () => {
      this.#pages.back();
      this.#restart = undefined;
      this.#turnPage();
    });
    this.#next.addEventListener("click", () => {
      const cursor = this.#page?.page.nextCursor;
      if (!cursor) return;
      this.#restart = undefined;
      if (!this.#pages.next(cursor)) {
        this.#pages.reset();
        this.#restart = restarted;
      }
      this.#turnPage();
    });
    this.root = h(
      "section",
      "fleet-health",
      this.#summary,
      h(
        "div",
        "host-results",
        h("div", "host-bar", h("h2", "", "Hosts"), this.#filter),
        this.#notice,
        this.#hosts,
        this.#navigation,
      ),
    );
    this.#navigation.hidden = true;
    this.#refresh();
  }

  update(state: LiveState, hostId: string | undefined): void {
    const prior = this.#state;
    // A route change passes the last state emitted, whose clock may be old.
    this.#state = { ...state, now: this.#viewer.state.now };
    const rescoped = state.scopeEpoch !== prior.scopeEpoch;
    if (rescoped || hostId !== this.#hostId) this.#select(hostId, rescoped);
    else {
      const covered = this.#covered(prior);
      if (state.phase === "live" && this.#disconnected)
        this.#needsRefresh ||= !covered;
      if (state.view?.health !== prior.view?.health) {
        this.#behind ||= !covered;
        this.#keepReported(prior);
      }
    }
    // A long feed update passes through "catching-up" on a working connection.
    if (state.phase === "live") this.#disconnected = false;
    else if (state.phase !== "catching-up") this.#disconnected = true;
    if (this.#disconnected) {
      if (this.#signal) {
        this.#signal.abort();
        this.#signal = undefined;
        this.#needsRefresh = true;
      }
      if (this.#healthSignal) {
        this.#healthSignal.abort();
        this.#healthSignal = undefined;
      }
    }
    this.#refresh();
  }

  #select(hostId: string | undefined, rescoped: boolean): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#healthSignal?.abort();
    this.#healthSignal = undefined;
    // The first page describes the same fleet under every filter.
    if (rescoped || this.#pageCursor) {
      this.#page = undefined;
      if (rescoped) this.#dropped.clear();
    }
    this.#hostId = hostId;
    this.#lookup = undefined;
    this.#restart = undefined;
    // Another filter asks the same operation, so the Hub's wait still holds.
    if (rescoped) {
      this.#message = undefined;
      this.#retryAt = 0;
      this.#healthProblem = undefined;
    }
    this.#pages.reset();
    this.#needsRefresh = true;
  }

  dispose(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#healthSignal?.abort();
    this.#healthSignal = undefined;
    clearTimeout(this.#timer);
  }

  /** The committed feed's entries by host. They outrank a paged reply's. */
  #feed(): Map<string, HostCapacityEntry> {
    return new Map(
      this.#state.view?.health.hosts?.map((host) => [host.hostId, host]),
    );
  }

  /** Whether the feed keeps every listed host current without another read. */
  #carried(): boolean {
    if (!this.#state.view?.health.hosts) return false;
    const feed = this.#feed();
    return !!this.#page?.items.every(({ hostId }) => feed.has(hostId));
  }

  /**
   * Keeps the feed's last word on each listed host, so one the feed drops does
   * not fall back to an older page entry and is known to be last reported.
   */
  #keepReported(prior: LiveState): void {
    const hosts = prior.view?.health.hosts;
    if (!hosts) return;
    const current = this.#feed();
    const listed = new Set(
      this.#listedWith(
        new Map(hosts.map((host) => [host.hostId, host])),
        new Map(),
      ).map(({ hostId }) => hostId),
    );
    for (const host of hosts) {
      if (current.has(host.hostId)) {
        this.#dropped.delete(host.hostId);
        continue;
      }
      if (listed.has(host.hostId))
        this.#dropped.set(host.hostId, { host, read: this.#reads });
    }
  }

  /**
   * Reconciles retained hosts with a read begun after the drop: a fresh page
   * entry replaces the feed's last word, and absence removes it only when the
   * page covered the whole fleet.
   */
  #reconcile(page: CapacityPage, read: number, complete: boolean): void {
    const feed = this.#feed();
    const fresh = new Set(page.items.map(({ hostId }) => hostId));
    for (const [hostId, entry] of this.#dropped) {
      if (feed.has(hostId)) this.#dropped.delete(hostId);
      else if (entry.read < read && (fresh.has(hostId) || complete))
        this.#dropped.delete(hostId);
    }
  }

  /** Whether a new health summary still describes the hosts already listed. */
  #covered(prior: LiveState): boolean {
    const health = this.#state.view?.health;
    const hosts = health?.hosts;
    const before = prior.view?.health.hosts;
    if (!hosts || !before || hosts.length !== before.length) return false;
    // A capped feed can leave a newly enrolled host out and only count it.
    if (health.activeHosts !== prior.view?.health.activeHosts) return false;
    const feed = this.#feed();
    return this.#carried() && before.every(({ hostId }) => feed.has(hostId));
  }

  #turnPage(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#page = undefined;
    this.#needsRefresh = true;
    this.#refresh();
  }

  #due(): boolean {
    const { now } = this.#state;
    if (now < Math.max(this.#retryAt, this.#viewer.capacityFrom)) return false;
    if (this.#needsRefresh || this.#message) return true;
    if (this.#behind && now - this.#readAt >= changeGapMs) return true;
    // A periodic read discovers hosts that only the capacity endpoint names.
    return now - this.#readAt >= repaintMs;
  }

  /** Whether the feed already supplies the one host the filter shows. */
  #inFeed(): boolean {
    return this.#matches([...this.#feed().values()]);
  }

  #refresh(): void {
    if (
      !this.#inFeed() &&
      !this.#signal &&
      this.#state.phase === "live" &&
      readsHosts(this.#state) &&
      this.#due()
    )
      this.#request();
    this.#refreshHealth();
    this.#render();
  }

  #refreshHealth(): void {
    const { now, phase, view } = this.#state;
    if (phase !== "live" || !view || !readsHealth(this.#state)) return;
    if (!holdRefreshDue(view.health, now)) return;
    const waitUntil = Math.max(this.#healthRetryAt, this.#viewer.capacityFrom);
    if (this.#healthSignal || now < waitUntil) return;
    const controller = new AbortController();
    this.#healthSignal = controller;
    this.#healthRetryAt = now + repaintMs;
    this.#viewer
      .refreshHealth(controller.signal)
      .then(() => {
        if (this.#healthSignal !== controller) return;
        this.#healthProblem = undefined;
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (error instanceof ViewerError && error.code === "superseded") return;
        this.#healthProblem = diagnostic(error, healthUnavailable);
        this.#healthRetryAt = this.#state.now + repaintMs;
      })
      .finally(() => {
        if (this.#healthSignal === controller) this.#healthSignal = undefined;
        this.#render();
      });
  }

  #request(): void {
    const controller = new AbortController();
    const read = ++this.#reads;
    this.#signal = controller;
    this.#needsRefresh = false;
    this.#behind = false;
    this.#load(controller.signal)
      .then(({ page, cursor, complete }) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#reconcile(page, read, complete);
        this.#page = page;
        this.#pageCursor = cursor;
        this.#message = undefined;
        this.#readAt = this.#viewer.state.now;
        // The feed may have moved on while this page was in flight.
        this.#refresh();
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        if (error instanceof ViewerError && error.code === "superseded") {
          this.#needsRefresh = true;
        } else if (
          this.#pages.index > 1 &&
          error instanceof ViewerError &&
          error.code === "cursor-invalid"
        ) {
          this.#pages.reset();
          this.#restart = diagnostic(error, restarted);
          this.#turnPage();
          return;
        } else if (
          error instanceof ViewerError &&
          error.code === "lookup-incomplete"
        ) {
          this.#message = incompleteLookup;
          this.#retryAt = this.#viewer.state.now + repaintMs;
        } else {
          // The saved cursor may be what the Hub refused, so start over.
          this.#lookup = undefined;
          this.#message = diagnostic(error, unavailable);
          this.#retryAt = this.#viewer.state.now + repaintMs;
        }
        this.#render();
      });
  }

  async #load(signal: AbortSignal) {
    if (this.#hostId) return this.#loadHost(this.#hostId, signal);
    const cursor = this.#pages.cursor;
    const page = await this.#viewer.capacity(
      { limit: pageLimit, ...(cursor ? { pageCursor: cursor } : {}) },
      signal,
    );
    return {
      page,
      cursor,
      complete: this.#pages.index === 1 && !page.page.hasMore,
    };
  }

  async #loadHost(hostId: string, signal: AbortSignal) {
    const lookup: HostLookup =
      this.#lookup?.hostId === hostId
        ? this.#lookup
        : { hostId, cursor: undefined, seen: new Set<string>() };
    this.#lookup = lookup;
    for (let read = 0; read < lookupPages; read += 1) {
      const cursor = lookup.cursor;
      const page = await this.#viewer.capacity(
        { limit: pageLimit, ...(cursor ? { pageCursor: cursor } : {}) },
        signal,
      );
      const { nextCursor } = page.page;
      if (this.#matches(page.items) || nextCursor === null) {
        this.#lookup = undefined;
        return { page, cursor, complete: false };
      }
      if (lookup.seen.has(nextCursor)) throw new ViewerError("cursor-invalid");
      lookup.seen.add(nextCursor);
      lookup.cursor = nextCursor;
    }
    throw new ViewerError("lookup-incomplete");
  }

  /**
   * Whether these hosts hold the one the filter may show. A host the filter
   * may not name never matches, so it loads and answers as an unknown one does.
   */
  #matches(hosts: readonly HostCapacityEntry[]): boolean {
    const scope = this.#state.authority?.fleetScope;
    return hosts.some(
      (host) => host.hostId === this.#hostId && hostFilterable(host, scope),
    );
  }

  #listed(): HostCapacityEntry[] {
    const dropped = new Map<string, HostCapacityEntry>(
      [...this.#dropped].map(([hostId, entry]) => [hostId, entry.host]),
    );
    return this.#listedWith(this.#feed(), dropped);
  }

  /** The hosts listed from a feed's entries and retained dropped reports. */
  #listedWith(
    feed: ReadonlyMap<string, HostCapacityEntry>,
    dropped: ReadonlyMap<string, HostCapacityEntry>,
  ): HostCapacityEntry[] {
    const scope = this.#state.authority?.fleetScope;
    if (this.#hostId) {
      const host =
        feed.get(this.#hostId) ??
        dropped.get(this.#hostId) ??
        this.#page?.items.find((item) => item.hostId === this.#hostId);
      return host && hostFilterable(host, scope) ? [host] : [];
    }
    const items = this.#page?.items ?? [];
    const listed = new Set(items.map(({ hostId }) => hostId));
    const hosts = items.map(
      (host) => feed.get(host.hostId) ?? dropped.get(host.hostId) ?? host,
    );
    // A host the feed dropped keeps its last report until a complete page
    // shows it or omits it.
    for (const [hostId, host] of dropped) {
      if (listed.has(hostId) || feed.has(hostId)) continue;
      listed.add(hostId);
      hosts.push(host);
    }
    // With no further page, a host only the feed names belongs on this one.
    if (this.#pages.index === 1 && !this.#page?.page.hasMore) {
      hosts.push(...this.#feedOnly(feed, dropped, listed));
    }
    return hosts.filter((host) => hostInScope(host, scope));
  }

  /** A complete page holds the hosts only the feed or its last report names. */
  #feedOnly(
    feed: ReadonlyMap<string, HostCapacityEntry>,
    dropped: ReadonlyMap<string, HostCapacityEntry>,
    listed: ReadonlySet<string>,
  ): HostCapacityEntry[] {
    const hosts: HostCapacityEntry[] = [];
    for (const host of feed.values())
      if (!listed.has(host.hostId)) hosts.push(host);
    for (const [hostId, host] of dropped)
      if (!listed.has(hostId) && !feed.has(hostId)) hosts.push(host);
    return hosts;
  }

  /** Whether the feed or a recent page still describes this host. */
  #current(hostId: string): boolean {
    const { now, phase } = this.#state;
    if (phase !== "live") return false;
    if (this.#feed().has(hostId)) return true;
    // A host the feed dropped is last reported, whatever the page age.
    if (this.#dropped.has(hostId)) return false;
    // A page is read again after `repaintMs`, and kept while that read runs.
    return !this.#message && now - this.#readAt < 2 * repaintMs;
  }

  /** One answer for every host a filter cannot show, whatever the reason. */
  #statusText(empty: boolean): string {
    const { authority, phase } = this.#state;
    if (!authority) return "Waiting for the Hub feed.";
    if (!readsHosts(this.#state))
      return "Your access does not include host details.";
    if (this.#message && !this.#inFeed()) return this.#message;
    if (!empty) return this.#restart ?? "";
    if (phase !== "live") return "Waiting for the Hub feed.";
    if (this.#signal || !this.#page) return "Loading hosts…";
    return this.#hostId ? "No matching host." : "No hosts to show.";
  }

  #renderSummary(hosts: readonly HostCapacityEntry[]): void {
    const { authority, now, phase, view } = this.#state;
    const live = phase === "live";
    const panels: HTMLElement[] = [];
    if (!authority || !view) panels.push(notice("Waiting for the Hub feed."));
    else if (!readsHealth(this.#state))
      panels.push(notice("Your access does not include fleet health."));
    else {
      const { health } = view;
      const known = authority.capabilities.includes("health.read");
      if (!live)
        panels.push(notice("Not live. Values are from the last report."));
      if (health.quarantineActive)
        panels.push(notice("The Hub is in quarantine. It offers no new work."));
      if (this.#healthProblem) panels.push(notice(this.#healthProblem));
      if (authority.fleetScope === "all" && !this.#hostId && hosts.length) {
        const complete =
          this.#pages.index === 1 && this.#page?.page.hasMore === false;
        const current = hosts.every(({ hostId }) => this.#current(hostId));
        panels.push(...totalsCards(hosts, complete, current));
      }
      panels.push(
        holdsCard(health, now, live),
        sourcesCard(health, known),
        effectsCard(health, known),
      );
    }
    paint(this.#summary, panels);
  }

  #renderHosts(hosts: readonly HostCapacityEntry[]): void {
    const { authority, now } = this.#state;
    const text = this.#statusText(!hosts.length);
    if (this.#notice.textContent !== text) this.#notice.textContent = text;
    this.#hosts.setAttribute("aria-busy", String(!!this.#signal));
    const cards = hosts.map((host) =>
      hostCard(host, {
        now,
        live: this.#current(host.hostId),
        wholeFleet: authority?.fleetScope === "all",
        filterable: hostFilterable(host, authority?.fleetScope),
        selected: host.hostId === this.#hostId,
      }),
    );
    paint(this.#hosts, cards.length ? [h("ul", "host-cards", ...cards)] : []);
  }

  #renderPicker(): void {
    const scope = this.#state.authority?.fleetScope;
    const known = this.#feed();
    for (const [hostId, entry] of this.#dropped)
      if (!known.has(hostId)) known.set(hostId, entry.host);
    for (const host of this.#page?.items ?? [])
      if (!known.has(host.hostId)) known.set(host.hostId, host);
    const options = [...known.values()]
      .filter((host) => hostFilterable(host, scope))
      .map((host) => choice(host.hostId, host.displayName));
    this.#filter.hidden = !readsHosts(this.#state) || !this.#state.view;
    const selected = this.#hostId ?? "";
    if (selected && !options.some(({ value }) => value === selected))
      options.push(choice(selected, "Selected host"));
    const next = [choice("", "All visible hosts"), ...options];
    const changed =
      next.length !== this.#picker.options.length ||
      next.some((option, index) => {
        const shown = this.#picker.options[index];
        return (
          shown?.value !== option.value ||
          shown.textContent !== option.textContent
        );
      });
    if (changed) this.#picker.replaceChildren(...next);
    if (this.#picker.value !== selected) this.#picker.value = selected;
  }

  #renderPager(): void {
    const index = this.#pages.index;
    const idle = this.#state.phase === "live" && !this.#signal;
    const more = this.#page?.page.hasMore ?? false;
    // A page in flight keeps the pager, and the focus inside it, in place.
    const single = index === 1 && !more;
    this.#navigation.hidden =
      !!this.#hostId || (single && (!this.#signal || this.#navigation.hidden));
    this.#back.disabled = !idle || index === 1;
    this.#next.disabled = !idle || !more;
    const text = `Page ${index}${this.#signal ? " · Updating" : ""}`;
    if (this.#position.textContent !== text) this.#position.textContent = text;
  }

  #render(): void {
    const hosts = readsHosts(this.#state) ? this.#listed() : [];
    this.#renderSummary(hosts);
    this.#renderPicker();
    this.#renderHosts(hosts);
    this.#renderPager();
    this.#schedule();
  }

  /**
   * Ages and probe times move without a feed update, also while offline. A due
   * probe marks its hold stale here. The open change poll brings its outcome.
   */
  #schedule(): void {
    clearTimeout(this.#timer);
    const { now, view } = this.#state;
    if (!view) return;
    const waits = [
      nextHoldDeadline(view.health, now),
      this.#behind ? this.#readAt + changeGapMs : undefined,
      this.#readAt + repaintMs,
      this.#retryAt,
      this.#viewer.capacityFrom,
      this.#healthRetryAt,
    ]
      .filter((at): at is number => at !== undefined && at > now)
      .map((at) => Math.ceil(at - now));
    this.#timer = setTimeout(
      () => this.update(this.#viewer.state, this.#hostId),
      Math.min(repaintMs, ...waits),
    );
  }
}

function paint(node: HTMLElement, children: HTMLElement[]): void {
  const next = children.map((child) => child.outerHTML).join("");
  if (node.innerHTML !== next) replaceWithFocus(node, ...children);
}
