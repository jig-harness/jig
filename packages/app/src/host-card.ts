// Scope: one Fleet Health host card. Workload counts appear exactly as the Hub
// returned them for this grant. Nothing here subtracts one from another, so a
// shared host never shows how much work the viewer cannot see.
import type {
  HostCapacityEntry,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h, link, timestamp, words } from "./dom.ts";
import {
  age,
  duration,
  isSilent,
  loadKnown,
  reported,
  tokenFields,
  wait,
} from "./health-model.ts";
import { hostHref, relayHref } from "./routes.ts";

export interface HostCardContext {
  readonly now: number;
  readonly live: boolean;
  /** The viewer sees the whole fleet, so slot use is the host's full use. */
  readonly wholeFleet: boolean;
  readonly filterable: boolean;
  readonly selected: boolean;
  /** The results waiting for approval on this host, of those the viewer sees. */
  readonly held?: readonly ViewerRowUpdate[];
}

export type Fact = readonly [
  label: string,
  value: string | number,
  style?: string,
];

export function facts(...entries: Fact[]): HTMLElement {
  return h(
    "dl",
    "health-facts",
    ...entries.map(([label, value, style]) =>
      h("div", "", h("dt", "", label), h("dd", style, value)),
    ),
  );
}

const ownerships: Partial<Record<HostCapacityEntry["ownership"], string>> = {
  mine: "Yours",
  team: "Team",
  peer: "Another member's",
};

const statusStyles: Record<HostCapacityEntry["status"], string> = {
  online: "ready",
  degraded: "checking",
  draining: "checking",
  offline: "blocked",
  quarantined: "blocked",
  revoked: "blocked",
};

function statusTag(host: HostCapacityEntry, live: boolean): HTMLElement {
  return live
    ? h("span", `tag ${statusStyles[host.status]}`, words(host.status))
    : h("span", "tag", `Last reported ${host.status}`);
}

/** A slot bar for a viewer who may see the host's full use. */
export function slotMeter(used: number, total: number): HTMLElement {
  const fill = h("i");
  const share = total > 0 ? Math.min(1, used / total) : 0;
  fill.style.width = `${Math.round(share * 100)}%`;
  const meter = h("div", "slot-meter", fill);
  // The slot counts beside it say the same in text.
  meter.setAttribute("aria-hidden", "true");
  return meter;
}

const limitReasons = new Map([
  ["paused", "Paused"],
  ["draining", "Draining"],
  ["accounts", "Accounts"],
  ["coding-tools", "Coding tools"],
  ["load", "Load"],
  ["disk", "Disk refuses writes"],
]);

function capacity(host: HostCapacityEntry, context: HostCardContext) {
  const known = loadKnown(host);
  const reason = host.limitedBy ? limitReasons.get(host.limitedBy) : undefined;
  const load = (value: number | null) =>
    known || value === null
      ? reported(value)
      : `Unknown (last report ${reported(value)})`;
  return [
    context.wholeFleet &&
      known &&
      host.usedSlots !== null &&
      host.totalSlots !== null &&
      slotMeter(host.usedSlots, host.totalSlots),
    facts(
      ["Slots in use", load(host.usedSlots)],
      [
        context.wholeFleet ? "Slots available" : "Slots unused by visible work",
        load(host.availableSlots),
      ],
      ["Total slots", reported(host.totalSlots)],
      ...(reason ? [["Limited by", reason] as const] : []),
      ["Active attempts", load(host.activeAttemptCount)],
      [
        "Unresolved effects",
        reported(host.unresolvedEffectCount),
        host.unresolvedEffectCount > 0 ? "checking-text" : "",
      ],
    ),
    h(
      "p",
      "muted",
      host.ownerLeaseRepos.length
        ? `Owner for ${host.ownerLeaseRepos.join(", ")}`
        : "No repository ownership reported",
    ),
  ];
}

function accountWalls(host: HostCapacityEntry, now: number): HTMLElement {
  const list = h("ul", "health-list");
  for (const wall of host.accountWalls) {
    const reset =
      wall.resetsAtMs == null
        ? wall.state === "ok"
          ? ""
          : " · Reset time unknown"
        : wall.resetsAtMs > now
          ? ` · Resets in ${wait(wall.resetsAtMs, now)}`
          : " · Reset was due. Waiting for a new report";
    const state = {
      ok: "Within limit",
      approaching: "Near limit",
      exhausted: "Limit reached",
    }[wall.state];
    list.append(
      h(
        "li",
        wall.state === "ok" ? "" : "checking-text",
        `${wall.provider}: ${state}${reset}`,
      ),
    );
  }
  return list.childElementCount
    ? list
    : h("p", "muted", "Account limits not reported");
}

/** What the Hub names the work with that a full disk holds up. */
const DISK = "disk:";

function holdDependency(dependency: string): string {
  if (dependency.startsWith(DISK))
    return `The disk refuses to keep the result of ${dependency.slice(DISK.length)}`;
  const installation = "installation-tool:";
  if (dependency.startsWith(installation))
    return `Installed coding tool ${dependency.slice(installation.length)} unavailable`;
  const prefix = "selected-tool:";
  return dependency.startsWith(prefix)
    ? `${dependency.slice(prefix.length)} coding tool unavailable`
    : dependency;
}

type Hold = HostCapacityEntry["circuitBreakerStates"][number];

function holdTiming(
  {
    dependency,
    state,
    opensUntilAtMs: opens,
  }: HostCapacityEntry["circuitBreakerStates"][number],
  now: number,
): string {
  if (dependency.startsWith(DISK)) return "Held. The machine keeps trying";
  if (state === "half-open") return "Checking recovery";
  if (opens == null) return "Held. Next check unknown";
  return opens > now
    ? `Held. Next check in ${wait(opens, now)}`
    : "Held. Check was due";
}

function holdText(hold: Hold, now: number): string {
  // A runner whose account the Hub refused: no check and no time ends that.
  const [, kind, runner] =
    /^(payer|stand-in):(.+)$/.exec(hold.dependency) ?? [];
  if (kind === "payer")
    return `${runner} may not start work until the administrator allows its account in Jig's setting payer`;
  if (kind)
    return `${runner} only stands in: it starts work when none of the payer's own accounts can`;
  return `${holdDependency(hold.dependency)}: ${holdTiming(hold, now)}`;
}

function hostHolds(host: HostCapacityEntry, now: number): HTMLElement {
  const list = h("ul", "health-list");
  for (const hold of host.circuitBreakerStates)
    if (hold.state !== "closed")
      list.append(h("li", "checking-text", holdText(hold, now)));
  if (list.childElementCount) return list;
  return h(
    "p",
    "muted",
    host.circuitBreakerStates.length
      ? "No machine holds reported"
      : "Machine hold state not reported",
  );
}

function rollingResults(host: HostCapacityEntry): (HTMLElement | false)[] {
  const metrics = host.metrics24h;
  if (!metrics) return [h("p", "muted", "24-hour results unavailable")];
  const tokens = metrics.tokenSummary;
  const attempts =
    metrics.completedAttempts +
    metrics.failedAttempts +
    metrics.abortedAttempts;
  return [
    facts(
      ["Completed attempts", reported(metrics.completedAttempts)],
      ["Failed attempts", reported(metrics.failedAttempts)],
      ["Aborted attempts", reported(metrics.abortedAttempts)],
      [
        "Median attempt",
        attempts
          ? metrics.medianAttemptDurationMs === null
            ? "Not reported"
            : duration(metrics.medianAttemptDurationMs)
          : "No attempts",
      ],
      [
        "Slot use",
        metrics.slotUtilizationPct === null
          ? "Not reported"
          : `${Math.round(metrics.slotUtilizationPct)}%`,
      ],
    ),
    tokens
      ? facts(
          ...tokenFields.map(
            ([field, label]): Fact => [label, reported(tokens[field])],
          ),
        )
      : h("p", "muted", "Token usage not reported"),
  ];
}

/** Since when a silent host has not called, and what waits for it. */
function silence(
  host: HostCapacityEntry,
  { now, held = [] }: HostCardContext,
): HTMLElement {
  const list = h("ul", "health-list");
  for (const row of held)
    list.append(
      h(
        "li",
        "",
        link(row.title ?? row.workId, relayHref("work", row.workId)),
        " can't be published until the machine is back",
      ),
    );
  return h(
    "section",
    "host-section",
    h("h4", "", "Silent"),
    h(
      "p",
      "checking-text",
      "No report since ",
      timestamp(host.lastSeenAtMs),
      ` (${age(host.lastSeenAtMs, now)} ago)`,
    ),
    list.childElementCount
      ? list
      : h("p", "muted", "No result you can see waits for approval on it"),
  );
}

export function hostCard(
  host: HostCapacityEntry,
  context: HostCardContext,
): HTMLLIElement {
  const { now, live, filterable } = context;
  const name = filterable
    ? link(host.displayName, hostHref(host.hostId), "record-title")
    : h("span", "record-title", host.displayName);
  if (filterable) name.dataset.focus = `host-${host.hostId}`;
  if (context.selected) name.setAttribute("aria-current", "true");
  const lastReport = age(host.lastSeenAtMs, now);
  const ownership = ownerships[host.ownership];
  return h(
    "li",
    "host-card",
    h(
      "div",
      "host-heading",
      h("h3", "", name),
      h(
        "div",
        "badges",
        statusTag(host, live),
        h("span", "tag", words(host.hostKind)),
        ownership && h("span", "tag", ownership),
        host.packageSetStatus === "mismatch" &&
          h("span", "tag blocked", "Package mismatch"),
      ),
    ),
    h(
      "p",
      "muted",
      host.totalSlots === null
        ? "No report yet · "
        : `Last report ${lastReport} · `,
      h("span", "mono", host.incarnation),
    ),
    live && isSilent(host) && silence(host, context),
    h(
      "section",
      "host-section",
      h("h4", "", context.wholeFleet ? "Workload" : "Workload you can see"),
      ...capacity(host, context),
    ),
    h(
      "section",
      "host-section",
      h("h4", "", "Account limits"),
      accountWalls(host, now),
    ),
    h(
      "section",
      "host-section",
      h("h4", "", "Machine holds"),
      hostHolds(host, now),
    ),
    h(
      "section",
      "host-section",
      h(
        "h4",
        "",
        context.wholeFleet
          ? "24 hours to the last report"
          : "Results you can see, 24 hours to the last report",
      ),
      ...rollingResults(host),
    ),
  );
}
