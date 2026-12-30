// Scope: how well the factory's slots are used, on top of Health. Figures come
// from the Hub's own launch records (`health.use`), so they need no provider:
// a flat plan with no usage window still shows its busy share. A Hub without
// the read hides the section; a narrower scope never sees it.
import type {
  HealthUseHost,
  HealthUseModel,
  HealthUsePayload,
  HealthUsePeriod,
} from "@jig/protocol/health-use";
import { h, paint } from "./dom.ts";
import { reported } from "./health-model.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 60_000;
const unservedMs = 20 * readMs;
const limitWords: Readonly<Record<string, string>> = {
  accounts: "held back by account limits",
  load: "held back by machine load",
  disk: "held back by a disk that refuses writes",
  paused: "paused",
  draining: "draining before a pause",
};

/** A share of slot time in whole percent; under 1% is never shown as 0. */
export function share({ busyMs, slotMs }: HealthUsePeriod): string {
  if (slotMs <= 0) return "No slot time yet";
  const pct = (busyMs / slotMs) * 100;
  if (pct > 0 && pct < 1) return "<1%";
  return `${Math.round(pct)}%`;
}

function totalOf(
  hosts: readonly HealthUseHost[],
  pick: "day" | "week",
): HealthUsePeriod {
  let busyMs = 0;
  let slotMs = 0;
  for (const host of hosts) {
    busyMs += host[pick].busyMs;
    slotMs += host[pick].slotMs;
  }
  const sinceMs = Math.min(...hosts.map((host) => host[pick].sinceMs));
  return { sinceMs, busyMs, slotMs, launches: 0, unmeasured: 0 };
}

const plural = (n: number, word: string) =>
  `${reported(n)} ${word}${n === 1 ? "" : "s"}`;

/** Why slots stand empty, in the order a person can act on. */
export function emptyReasons(use: HealthUsePayload): string[] {
  const reasons: string[] = [];
  let idle = 0;
  for (const host of use.hosts) {
    if (host.busyNow === null) {
      reasons.push(
        `${host.label}: no report in the last 5 minutes, so its slots are not counted`,
      );
      continue;
    }
    const usable = Math.min(host.usableSlots ?? host.slots, host.slots);
    const room = Math.max(0, host.slots - host.busyNow);
    const free = Math.min(room, host.availableSlots ?? 0);
    const held = Math.min(room - free, host.slots - usable);
    if (held > 0)
      reasons.push(
        `${plural(held, "slot")} on ${host.label} ${limitWords[host.limitedBy ?? ""] ?? "held back by the machine"}`,
      );
    idle += free;
  }
  if (use.waitingForApproval > 0)
    reasons.push(
      `${plural(use.waitingForApproval, "result")} finished, waiting for approval`,
    );
  if (idle > 0)
    reasons.push(
      use.waitingForHost > 0
        ? `${plural(idle, "slot")} free while ${plural(use.waitingForHost, "item")} ${use.waitingForHost === 1 ? "waits" : "wait"} for a machine`
        : `${plural(idle, "slot")} free: no work is waiting`,
    );
  return reasons;
}

function counts(record: Readonly<Record<string, number>>): string {
  const entries = Object.entries(record).sort((a, b) => b[1] - a[1]);
  return entries.length === 0
    ? "none"
    : entries
        .map(
          ([name, n]) =>
            `${reported(n)} ${name === "unknown" ? "of no recorded kind" : name}`,
        )
        .join(", ");
}

function tokens(model: HealthUseModel): string {
  if (model.tokenLaunches === 0) return "No run reported its tokens.";
  const millions = model.tokens / 1_000_000;
  const amount =
    millions >= 0.1 ? `${millions.toFixed(1)}M` : reported(model.tokens);
  return `${amount} input and output tokens, from ${reported(model.tokenLaunches)} of ${reported(model.week.launches)} runs.`;
}

function modelRow(host: HealthUseHost, model: HealthUseModel, open: boolean) {
  const key = `use-${host.hostId}-${model.model}`;
  const gauge = h("meter");
  gauge.min = 0;
  gauge.max = model.day.slotMs;
  gauge.value = model.day.busyMs;
  gauge.setAttribute(
    "aria-label",
    "Share of observed slot time busy in the last 24 hours",
  );
  const modelShare = (period: HealthUsePeriod) =>
    period.unmeasured > 0 ? "Unknown" : share(period);
  const measured = model.day.slotMs > 0 && model.day.unmeasured === 0;
  if (measured) gauge.setAttribute("aria-valuetext", modelShare(model.day));
  const detail = h("details", "account-budget");
  detail.dataset.account = key;
  detail.open = open;
  const summary = h(
    "summary",
    "",
    h("span", "budget-name", model.model ?? ""),
    h(
      "span",
      "budget-usage",
      ...(measured ? [gauge] : []),
      h("span", "", `${modelShare(model.day)} 24h`),
    ),
    h("span", "budget-timing", h("small", "", `${modelShare(model.week)} 7d`)),
  );
  summary.dataset.focus = key;
  detail.append(
    summary,
    h(
      "p",
      "",
      `${plural(model.week.launches, "run")} in 7 days: ${counts(model.kinds)}.`,
    ),
    h("p", "", `Results: ${counts(model.results)}.`),
    h("p", "muted", tokens(model)),
    model.week.unmeasured > 0
      ? h(
          "p",
          "muted",
          `${plural(model.week.unmeasured, "run")} ended without a recorded end, so ${model.week.unmeasured === 1 ? "its" : "their"} time is not counted.`,
        )
      : h("span"),
  );
  return detail;
}

function hostBlock(
  host: HealthUseHost,
  nowMs: number,
  live: boolean,
  isOpen: (key: string) => boolean,
) {
  const busy =
    live && host.busyNow !== null
      ? `${reported(host.busyNow)} of ${reported(host.slots)} slots busy now`
      : "Slots busy now unknown";
  const report =
    host.reportedAtMs === null
      ? "no report yet"
      : `report ${Math.max(0, Math.round((nowMs - host.reportedAtMs) / 60_000))}m old`;
  return h(
    "div",
    "use-host",
    h("h3", "", `${host.label} · ${busy}`),
    h(
      "p",
      "muted",
      `Busy ${share(host.day)} in 24 hours, ${share(host.week)} in 7 days · ${report}`,
    ),
    ...host.models
      .filter((model) => model.model !== null)
      .map((model) =>
        modelRow(host, model, isOpen(`use-${host.hostId}-${model.model}`)),
      ),
  );
}

export class HealthUseSection {
  readonly root = h("section", "health-card health-use");
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #use: HealthUsePayload | undefined;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.root.setAttribute("aria-label", "Use of slots");
    this.root.hidden = true;
  }

  update(state: LiveState, allowed: boolean): void {
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.dispose();
      this.#use = undefined;
      this.#problem = undefined;
      this.#readFrom = 0;
    }
    const wanted = allowed && state.authority?.fleetScope === "all";
    if (
      wanted &&
      state.phase === "live" &&
      !this.#reading &&
      state.now >= this.#readFrom
    )
      void this.#read();
    this.#render(state, wanted);
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    let nextMs = readMs;
    try {
      this.#use = await this.#viewer.healthUse(reading.signal);
      this.#problem = undefined;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#use = undefined;
        nextMs = unservedMs;
      } else this.#problem = diagnostic(error, "Slot use unavailable.");
    }
    if (reading.signal.aborted) return;
    this.#reading = undefined;
    const { state } = this.#viewer;
    this.#readFrom = state.now + nextMs;
    this.#render(state, true);
  }

  #render(state: LiveState, wanted: boolean): void {
    const use = this.#use;
    this.root.hidden =
      !wanted || use?.withheld === true || (!use && !this.#problem);
    if (this.root.hidden) return;
    if (!use) {
      paint(this.root, [
        h("h2", "", "Use of slots"),
        h("p", "checking-text", this.#problem ?? ""),
      ]);
      return;
    }
    const open = new Set(
      [...this.root.querySelectorAll<HTMLDetailsElement>("details[open]")].map(
        (node) => node.dataset.account ?? "",
      ),
    );
    paint(this.root, this.#nodes(use, state, open));
  }

  #nodes(use: HealthUsePayload, state: LiveState, open: Set<string>) {
    const { hosts, serverTimeMs } = use;
    // A host without a recent report says nothing about now.
    const known = hosts.filter((host) => host.busyNow !== null);
    const slots = known.reduce((sum, host) => sum + host.slots, 0);
    const busy = known.reduce((sum, host) => sum + (host.busyNow ?? 0), 0);
    const day = totalOf(hosts, "day");
    const week = totalOf(hosts, "week");
    const problem =
      state.phase === "live" ? this.#problem : "Showing the last reading.";
    const reasons = problem ? [] : emptyReasons(use);
    const olderRuns = hosts
      .flatMap((host) => host.models)
      .reduce(
        (sum, model) => sum + (model.model === null ? model.week.launches : 0),
        0,
      );
    return [
      h(
        "h2",
        "",
        ...(known.length > 0 && !problem
          ? [
              h("strong", "", `${reported(busy)} of ${reported(slots)}`),
              " slots busy now",
            ]
          : ["Slots busy now unknown"]),
      ),
      ...(problem ? [h("p", "checking-text", problem)] : []),
      h(
        "p",
        "",
        `Busy ${share(day)} of observed slot time in the last 24 hours, ${share(week)} over 7 days. Gaps in machine reports are excluded.`,
      ),
      ...(reasons.length > 0
        ? [
            h("h3", "", "Slot status"),
            h(
              "ul",
              "health-readout",
              ...reasons.map((reason) => h("li", "", reason)),
            ),
          ]
        : []),
      h("h3", "", "Models by machine"),
      ...hosts.map((host) =>
        hostBlock(host, serverTimeMs, !problem, (key) => open.has(key)),
      ),
      ...(use.hostsLeftOut > 0
        ? [
            h(
              "p",
              "muted",
              `${plural(use.hostsLeftOut, "smaller machine")} not listed.`,
            ),
          ]
        : []),
      h("p", "muted", "Busy slots include results still held for approval."),
      ...(olderRuns
        ? [
            h(
              "p",
              "muted",
              `Older runs without a recorded model: ${reported(olderRuns)}`,
            ),
          ]
        : []),
    ];
  }
}
