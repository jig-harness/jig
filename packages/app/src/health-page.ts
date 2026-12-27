// Scope: the overview of Health: what the Hub knows of its own state, how many
// slots are in use, and what it does not report yet. Each host's own report is
// host-card.ts.
import type {
  HostCapacityEntry,
  ViewerHealthSummary,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, words } from "./dom.ts";
import { utcText } from "./wall-time.ts";
import { sourceBudgetFacts } from "./health-source-budgets.ts";
import { sourceReadFacts } from "./health-source-reads.ts";
import { unreadPullFacts } from "./health-unread-pulls.ts";
import { tokenRenewalFacts } from "./health-token-renewals.ts";
import { webhookRefusalFacts } from "./health-webhook-refusals.ts";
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
      "Jig holds",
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
    "Jig holds",
    "paused",
    "Calls Jig holds back",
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

const reportTime = (at: number | null) =>
  at === null ? "No report seen" : utcText(at);

function reviewersFact(
  health: ViewerHealthSummary,
  live: boolean,
): HTMLElement[] {
  const reviewers = health.reviewers ?? [];
  if (reviewers.length === 0) return [];
  return [
    fact(
      "Reviewers",
      "health",
      "Reviews and checks reported by GitHub",
      h(
        "ul",
        "health-list",
        ...reviewers.map((row) =>
          h(
            "li",
            row.silentSinceMs === null ? "" : "checking-text",
            h("span", "mono", row.repo),
            ` · ${row.reviewer} · ${row.waitingHeads} ${row.waitingHeads === 1 ? "commit" : "commits"} waiting`,
            h("p", "muted", reportTime(row.lastReportAtMs)),
            row.silentSinceMs !== null
              ? h(
                  "p",
                  "",
                  `Silent since ${reportTime(row.silentSinceMs)}. ${live ? "Starts and affected rounds are held." : "Starts and affected rounds were held at the last report."}`,
                )
              : row.recoveredAtMs !== null &&
                  h(
                    "p",
                    "muted",
                    `Reported again at ${reportTime(row.recoveredAtMs)}.`,
                  ),
          ),
        ),
      ),
      !!health.reviewersOmitted &&
        h(
          "p",
          "muted",
          `${health.reviewersOmitted} more reviewer readings are available from your administrator.`,
        ),
    ),
  ];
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
    ? `Across ${reported(hosts)} ${hosts === 1 ? "machine" : "machines"}`
    : "Covers only the machines listed below";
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
    rows,
    ...scope
  }: HealthScope & {
    readonly live: boolean;
    readonly known: boolean;
    readonly rows: Iterable<ViewerRowUpdate>;
  },
): HTMLElement[] {
  return [
    holdsFact(health, now, live),
    sourcesFact(health, live),
    ...sourceReadFacts(health, now, live),
    ...unreadPullFacts(rows, live),
    ...reviewersFact(health, live),
    ...tokenRenewalFacts(health, live),
    ...sourceBudgetFacts(health, now),
    ...webhookRefusalFacts(health),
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
    hostId ? "One machine" : wholeFleet ? "All machines" : "",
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
    hostId ? "Return to all machines" : "Inspect this machine",
  );
  return h("li", "", row);
}

export function hostReports(
  hosts: readonly HostCapacityEntry[],
  scope: HealthScope,
): HTMLElement[] {
  if (!hosts.length) return [];
  return [
    h("h3", "eyebrow host-reports-title", icon("work", 15), "Machine reports"),
    h("ul", "host-reports", ...hosts.map((host) => hostReport(host, scope))),
    ...(hosts.some(scope.filterable)
      ? [
          h(
            "p",
            "muted",
            scope.hostId
              ? "Choose the machine to return to all reports."
              : "Choose a machine to inspect its report.",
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
      "Missing reports never count as idle slots. A sum of slots leaves out machines that are offline, quarantined or revoked, and says so.",
    ),
    h(
      "p",
      "",
      "Days without evidence stay gaps rather than zero. Totals that also rest on work outside your grant are withheld, and purged days are withdrawn. Jig does not record stalled work yet, so this page leaves it out.",
    ),
  );
  return how;
}
