// Scope: the overview of Health: what the Hub knows of its own state, how many
// slots are in use, and what it does not report yet. Each host's own report is
// host-card.ts.
import type {
  HostCapacityEntry,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import { h, words } from "./dom.ts";
import { sourceBudgetFacts } from "./health-source-budgets.ts";
import {
  age,
  emptyHolds,
  fleetTotals,
  holdTiming,
  loadKnown,
  reported,
  takesWork,
  tallyText,
  tokenFields,
} from "./health-model.ts";
import { type Fact, facts, slotMeter } from "./host-card.ts";
import { icon, type IconName } from "./icons.ts";
import { hostHref } from "./routes.ts";

export interface HealthScope {
  readonly wholeFleet: boolean;
  /** The one host a person chose to look at. */
  readonly hostId: string | undefined;
  /** Whether the hosts listed are all there are. */
  readonly complete: boolean;
  readonly current: (hostId: string) => boolean;
  readonly filterable: (host: HostCapacityEntry) => boolean;
  readonly now: number;
}

const heading = (title: string, side: string) =>
  h(
    "div",
    "health-heading",
    h("h2", "", title),
    side && h("span", "eyebrow", side),
  );

/** The place of the design's chart. No Hub records when a pull request merged,
 * and a chart without that would be made up. */
export function mergedPulls(): HTMLElement {
  return h(
    "section",
    "health-card health-merged",
    h("h2", "", h("strong", "", "Unknown"), " merged PRs"),
    h(
      "p",
      "muted",
      "The Hub does not report when a pull request merged yet, so there is no chart to draw.",
    ),
    h(
      "ul",
      "health-readout",
      ...["Median cycle", "Agent hours", "Stalled work"].map((name) =>
        h("li", "", `${name} · Unknown`),
      ),
    ),
  );
}

function fact(
  title: string,
  sign: IconName,
  note: string,
  ...children: (Node | false)[]
): HTMLElement {
  return h(
    "section",
    "health-card health-fact",
    h("h3", "", icon(sign, 17), title),
    h("p", "muted", note),
    ...children,
  );
}

/** The number a card is about, or that nobody reported one. */
const figure = (total: number | undefined) =>
  h(
    "strong",
    `health-figure${total ? " checking-text" : ""}`,
    total === undefined ? "Unknown" : reported(total),
  );

function holdsFact(
  health: ViewerHealthSummary,
  now: number,
  live: boolean,
): HTMLElement {
  const evidence = health.hubCircuitBreakers;
  if (!evidence?.holds.length)
    return fact(
      "Hub holds",
      "paused",
      emptyHolds(evidence, live),
      figure(evidence?.complete ? 0 : undefined),
    );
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
  return fact(
    "Hub holds",
    "paused",
    "Calls the Hub holds back",
    figure(evidence.holds.length),
    list,
    !evidence.complete && h("p", "checking-text", "More holds may be active."),
  );
}

/** A Hub that knows how its sources are says what it holds back from them too.
 * An empty list from any other Hub establishes nothing. */
function sourcesFact(health: ViewerHealthSummary, live: boolean) {
  const sources = health.degradedSources;
  if (!sources.length) {
    const known = health.hubCircuitBreakers !== undefined;
    return fact(
      "Degraded sources",
      "health",
      known
        ? `No source is short of facts${live ? "" : " at the last report"}.`
        : "Source health unknown.",
      figure(known ? 0 : undefined),
    );
  }
  return fact(
    "Degraded sources",
    "health",
    "Sources with missing or old facts",
    figure(sources.length),
    h(
      "ul",
      "health-list",
      ...sources.map((source) => h("li", "mono checking-text", source)),
    ),
  );
}

function effectsFact(health: ViewerHealthSummary, known: boolean) {
  const total = health.escalatedEffects;
  return fact(
    "Escalated effects",
    "warning",
    "Outcomes a person must settle",
    figure(total || known ? total : undefined),
  );
}

function coverageOf(hosts: number, complete: boolean): string {
  return complete
    ? `Across ${reported(hosts)} ${hosts === 1 ? "host" : "hosts"}`
    : "Covers only the hosts listed below";
}

function tokensFact(
  hosts: readonly HostCapacityEntry[],
  complete: boolean,
): HTMLElement {
  const { tokens, hosts: count } = fleetTotals(hosts);
  return fact(
    "Tokens over 24 hours",
    "clock",
    `${coverageOf(count, complete)}, for the runs that reported their use.`,
    facts(
      ...tokenFields.map(
        ([field, label]): Fact => [label, tallyText(tokens[field], count)],
      ),
    ),
  );
}

/** What the Hub reports of itself, where the design has its three trends. */
export function healthFacts(
  health: ViewerHealthSummary,
  hosts: readonly HostCapacityEntry[],
  {
    live,
    known,
    now,
    ...scope
  }: HealthScope & { readonly live: boolean; readonly known: boolean },
): HTMLElement[] {
  return [
    holdsFact(health, now, live),
    sourcesFact(health, live),
    ...sourceBudgetFacts(health, now),
    effectsFact(health, known),
    ...(scope.wholeFleet && !scope.hostId && hosts.length
      ? [tokensFact(hosts, scope.complete)]
      : []),
  ];
}

/** One mark for each slot, host by host, while they are few enough to count. */
function slots(hosts: readonly HostCapacityEntry[]): HTMLElement {
  const { usedSlots, totalSlots } = fleetTotals(hosts);
  const counted = hosts.filter(
    (host) => takesWork(host) && (host.totalSlots ?? 0) > 0,
  );
  // The gap between two hosts takes room on a phone as a slot does.
  if (totalSlots + counted.length > 40) return slotMeter(usedSlots, totalSlots);
  const marks = h(
    "div",
    "slot-marks",
    ...counted.map((host) => {
      const group = h(
        "span",
        "",
        ...Array.from({ length: host.totalSlots ?? 0 }, (_, index) =>
          h("i", index < (host.usedSlots ?? 0) ? "used" : ""),
        ),
      );
      // Every slot is as wide as the next, whichever host it is on.
      group.style.flexGrow = String(host.totalSlots);
      return group;
    }),
  );
  marks.setAttribute("aria-hidden", "true");
  return marks;
}

/** Only a viewer of the whole fleet gets a sum: anyone else's slot counts are
 * the part of each host that they may see. */
export function capacityNow(
  hosts: readonly HostCapacityEntry[],
  { wholeFleet, hostId, complete, current }: HealthScope,
): HTMLElement[] {
  const recent = hosts.filter(({ hostId }) => current(hostId));
  const { usedSlots, totalSlots, excluded } = fleetTotals(recent);
  const counted = recent.length - excluded;
  const title = heading(
    "Capacity now",
    hostId ? "One host" : wholeFleet ? "Whole fleet" : "",
  );
  const unknown = h("p", "health-figure", "Unknown load");
  if (!wholeFleet || !hosts.length) return [title, unknown];
  const unreported = hosts.filter(
    ({ totalSlots }) => totalSlots === null,
  ).length;
  const unavailable = excluded - unreported;
  const left = unavailable
    ? ` ${reported(unavailable)} offline, quarantined or revoked left out.`
    : "";
  const stale = recent.length < hosts.length ? " Older reports left out." : "";
  const missing = unreported ? ` ${reported(unreported)} not reported.` : "";
  const coverage = hostId
    ? []
    : [
        h(
          "p",
          "muted",
          `${coverageOf(hosts.length, complete)}.${left}${missing}${stale}`,
        ),
      ];
  if (!counted) return [title, unknown, ...coverage];
  return [
    title,
    h(
      "p",
      "capacity-sum",
      h(
        "strong",
        "health-figure",
        reported(usedSlots),
        h("small", "", ` / ${reported(totalSlots)}`),
      ),
      " slots in use",
    ),
    slots(recent),
    ...coverage,
  ];
}

function hostReport(
  host: HostCapacityEntry,
  { wholeFleet, hostId, current, filterable, now }: HealthScope,
): HTMLElement {
  const known = loadKnown(host);
  const fresh = current(host.hostId);
  const state = !fresh
    ? "Stale"
    : host.status === "online"
      ? "Current"
      : words(host.status);
  const said = [
    h(
      "span",
      "",
      h("b", "", host.displayName),
      h(
        "small",
        fresh && host.status === "online" ? "" : "checking-text",
        `${state} · ${age(host.lastSeenAtMs, now)} ago`,
      ),
    ),
    h(
      "span",
      "",
      !known
        ? "Unknown"
        : wholeFleet
          ? `${reported(host.usedSlots)} / ${reported(host.totalSlots)} used`
          : "",
    ),
  ];
  if (!filterable(host)) return h("li", "", h("div", "host-report", ...said));
  const row = h("a", "host-report", ...said, icon("inspect", 16));
  row.href = hostHref(hostId ? undefined : host.hostId);
  row.dataset.focus = `report-${host.hostId}`;
  row.setAttribute(
    "aria-description",
    hostId ? "Return to all hosts" : "Inspect this host",
  );
  return h("li", "", row);
}

export function hostReports(
  hosts: readonly HostCapacityEntry[],
  scope: HealthScope,
): HTMLElement[] {
  if (!hosts.length) return [];
  return [
    h("h3", "eyebrow host-reports-title", icon("work", 15), "Host reports"),
    h("ul", "host-reports", ...hosts.map((host) => hostReport(host, scope))),
    ...(hosts.some(scope.filterable)
      ? [
          h(
            "p",
            "muted",
            scope.hostId
              ? "Choose the host to return to all reports."
              : "Choose a host to inspect its report.",
          ),
        ]
      : []),
  ];
}

export function howToRead(): HTMLElement {
  const how = h(
    "details",
    "health-how",
    h("summary", "", "How to read this page"),
    h(
      "p",
      "",
      "Missing reports never count as idle slots. A sum of slots leaves out hosts that are offline, quarantined or revoked, and says so.",
    ),
    h(
      "p",
      "",
      "The Hub does not report merges over time, the time from pickup to merge, agent hours or stalls yet. Their places say Unknown instead of zero.",
    ),
  );
  return how;
}
