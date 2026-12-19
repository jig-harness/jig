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
      h("p", "muted", "Slots in use"),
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
  #signal: AbortController | undefined;
  #message: string | undefined;
  #needsRefresh = true;
  #retryAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(viewer: LiveViewer, hostId?: string) {
    this.#viewer = viewer;
    this.#state = viewer.state;
    this.#hostId = hostId;
    this.#hosts.tabIndex = -1;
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
      this.#turnPage();
    });
    this.#next.addEventListener("click", () => {
      const cursor = this.#page?.page.nextCursor;
      if (!cursor) return;
      if (!this.#pages.next(cursor)) this.#pages.reset();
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
        this.#hosts,
        this.#navigation,
      ),
    );
    this.#refresh();
  }

  update(state: LiveState, hostId: string | undefined): void {
    const prior = this.#state;
    this.#state = state;
    if (state.scopeEpoch !== prior.scopeEpoch || hostId !== this.#hostId) {
      this.#hostId = hostId;
      this.#signal?.abort();
      this.#signal = undefined;
      this.#page = undefined;
      this.#message = undefined;
      this.#pages.reset();
      this.#needsRefresh = true;
    } else if (state.view?.health !== prior.view?.health) {
      this.#needsRefresh ||= !this.#covered(prior);
    }
    if (state.phase !== "live" && this.#signal) {
      this.#signal.abort();
      this.#signal = undefined;
      this.#needsRefresh = true;
    }
    this.#refresh();
  }

  dispose(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    clearTimeout(this.#timer);
  }

  /** The committed feed's entries by host. They outrank a paged reply's. */
  #feed(): Map<string, HostCapacityEntry> {
    return new Map(
      this.#state.view?.health.hosts?.map((host) => [host.hostId, host]),
    );
  }

  /** Whether the new health summary already describes every listed host. */
  #covered(prior: LiveState): boolean {
    const feed = this.#feed();
    const before = prior.view?.health.hosts ?? [];
    return (
      !!this.#page &&
      feed.size === before.length &&
      before.every(({ hostId }) => feed.has(hostId)) &&
      this.#page.items.every(({ hostId }) => feed.has(hostId))
    );
  }

  #turnPage(): void {
    this.#signal?.abort();
    this.#signal = undefined;
    this.#page = undefined;
    this.#needsRefresh = true;
    this.#refresh();
  }

  #refresh(): void {
    const due =
      this.#needsRefresh ||
      (!!this.#message && this.#state.now >= this.#retryAt);
    const inFeed = this.#matches([...this.#feed().values()]);
    if (
      due &&
      !inFeed &&
      !this.#signal &&
      this.#state.phase === "live" &&
      readsHosts(this.#state)
    )
      this.#request();
    this.#render();
  }

  #request(): void {
    const controller = new AbortController();
    this.#signal = controller;
    this.#needsRefresh = false;
    this.#load(controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        this.#signal = undefined;
        this.#page = page;
        this.#message = undefined;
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
          this.#turnPage();
          return;
        } else {
          this.#message = diagnostic(error, "Host capacity unavailable.");
          const asked = error instanceof ViewerError ? error.retryMs : 0;
          this.#retryAt = this.#state.now + Math.max(repaintMs, asked ?? 0);
        }
        this.#render();
      });
  }

  async #load(signal: AbortSignal): Promise<CapacityPage> {
    let cursor = this.#pages.cursor;
    const seen = new Set<string>();
    while (true) {
      const page = await this.#viewer.capacity(
        { limit: pageLimit, ...(cursor ? { pageCursor: cursor } : {}) },
        signal,
      );
      const { nextCursor } = page.page;
      if (!this.#hostId || nextCursor === null || this.#matches(page.items))
        return page;
      if (seen.has(nextCursor)) throw new ViewerError("cursor-invalid");
      seen.add(nextCursor);
      cursor = nextCursor;
    }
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
    const scope = this.#state.authority?.fleetScope;
    const feed = this.#feed();
    const items = this.#page?.items ?? [];
    if (this.#hostId) {
      const host =
        feed.get(this.#hostId) ??
        items.find(({ hostId }) => hostId === this.#hostId);
      return host && hostFilterable(host, scope) ? [host] : [];
    }
    const hosts = this.#page
      ? items.map((host) => feed.get(host.hostId) ?? host)
      : this.#pages.index === 1
        ? [...feed.values()]
        : [];
    return hosts.filter((host) => hostInScope(host, scope));
  }

  /** One answer for every host a filter cannot show, whatever the reason. */
  #emptyMessage(): string {
    if (this.#message) return this.#message;
    if (this.#state.phase !== "live") return "Waiting for the Hub feed.";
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
      if (authority.fleetScope === "all" && !this.#hostId && hosts.length) {
        const complete =
          this.#pages.index === 1 && this.#page?.page.hasMore === false;
        panels.push(...totalsCards(hosts, complete));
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
    const { authority, now, phase } = this.#state;
    this.#hosts.setAttribute("aria-busy", String(!!this.#signal));
    if (!hosts.length) {
      const text = readsHosts(this.#state)
        ? this.#emptyMessage()
        : "Your access does not include host details.";
      paint(this.#hosts, [notice(text)]);
      return;
    }
    const list = h(
      "ul",
      "host-cards",
      ...hosts.map((host) =>
        hostCard(host, {
          now,
          live: phase === "live",
          wholeFleet: authority?.fleetScope === "all",
          filterable: hostFilterable(host, authority?.fleetScope),
          selected: host.hostId === this.#hostId,
        }),
      ),
    );
    paint(this.#hosts, this.#message ? [notice(this.#message), list] : [list]);
  }

  #renderPicker(): void {
    const scope = this.#state.authority?.fleetScope;
    const known = this.#feed();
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
    this.#navigation.hidden = !!this.#hostId || (index === 1 && !more);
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

  /** Ages and probe times move without a feed update, also while offline. */
  #schedule(): void {
    clearTimeout(this.#timer);
    const { now, view } = this.#state;
    if (!view) return;
    const due = nextHoldDeadline(view.health, now);
    this.#timer = setTimeout(
      () => this.update(this.#viewer.state, this.#hostId),
      due === undefined ? repaintMs : Math.min(repaintMs, Math.ceil(due - now)),
    );
  }
}

function paint(node: HTMLElement, children: HTMLElement[]): void {
  const next = children.map((child) => child.outerHTML).join("");
  if (node.innerHTML !== next) replaceWithFocus(node, ...children);
}
