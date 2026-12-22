// Scope: the rolling upgrade on Fleet Health: when its status is read, and what
// a person sees of the rollout and of each host. A Hub that takes part in none
// does not serve the status, and then the page has no such section.
import type {
  RolloutInstallation,
  RolloutStatus,
} from "@jig/protocol/rolling-upgrade-viewer";
import { h, paint, words } from "./dom.ts";
import { age, reported, wait } from "./health-model.ts";
import { type Fact, facts } from "./host-card.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError } from "./protocol.ts";

const readMs = 30_000;
/** A Hub starts to serve the status only when it is configured or upgraded. */
const unservedMs = 20 * readMs;

const rolloutTones: Record<RolloutStatus["state"], string> = {
  off: "",
  idle: "",
  active: "ready",
  paused: "checking",
  halted: "blocked",
};

const hostTones: Record<RolloutInstallation["state"], string> = {
  current: "",
  target: "ready",
  switching: "checking",
  held: "blocked",
  unlisted: "blocked",
  revoked: "blocked",
  unreachable: "checking",
  unreported: "checking",
};

const shortDigest = (digest: string) =>
  digest.replace("sha256:", "").slice(0, 12);

const tag = (state: string, tone: string) =>
  h("span", `tag ${tone}`.trimEnd(), words(state));

function hostRow(host: RolloutInstallation, now: number): HTMLElement {
  const packages = Object.entries(host.packages)
    .map(([name, digest]) => `${name} ${shortDigest(digest)}`)
    .join(", ");
  const rows: Fact[] = [
    ["Step", host.step ?? "None"],
    ["Packages", packages || "Not reported", packages ? "mono" : ""],
    ["Open work", reported(host.attempts)],
    [
      "Last contact",
      host.lastContactAtMs === null
        ? "None since the hub started"
        : age(host.lastContactAtMs, now),
    ],
    ["Next", host.nextAction],
  ];
  return h(
    "li",
    "rollout-host",
    h(
      "div",
      "health-heading",
      h("h3", "", host.label),
      tag(host.state, hostTones[host.state]),
    ),
    facts(...rows),
  );
}

function rolloutFacts(status: RolloutStatus, now: number): Fact[] {
  const { approval, hub, installations, overlapEndsAtMs } = status;
  const checked = status.revocationsCheckedAtMs;
  const rows: (Fact | false)[] = [
    ["Next", status.nextAction],
    [
      "The hub",
      `${hub.step ? `${hub.step} · ` : ""}${shortDigest(hub.digest)}`,
      "mono",
    ],
    status.handover !== null && ["Handover", words(status.handover)],
    status.transitionId !== null && [
      "Machines at the last step",
      `${reported(status.upgraded)} of ${reported(installations.length)}`,
    ],
    status.transitionId !== null && [
      "Machines out of work",
      approval
        ? `${reported(status.unavailable)}, at most ${reported(approval.maxUnavailable)} at a time`
        : reported(status.unavailable),
    ],
    approval !== null && [
      "Approved",
      `by ${approval.by}, ${until(approval.expiresAtMs, now)}`,
    ],
    overlapEndsAtMs !== null && ["Mixed packages", until(overlapEndsAtMs, now)],
    checked !== null && ["Last revocation check", age(checked, now)],
  ];
  return rows.filter((row): row is Fact => row !== false);
}

const until = (endMs: number, now: number) =>
  endMs > now ? `for another ${wait(endMs, now)}` : "expired";

function card(
  status: RolloutStatus,
  now: number,
  problem?: string,
): HTMLElement {
  const { installations, stoppedBecause, transitionId } = status;
  return h(
    "section",
    "health-card rollout",
    h(
      "div",
      "health-heading",
      h("h2", "", "Rolling upgrade"),
      tag(status.state, rolloutTones[status.state]),
    ),
    transitionId !== null && h("p", "muted", transitionId),
    problem !== undefined && h("p", "checking-text", problem),
    stoppedBecause !== null && h("p", "bad", stoppedBecause),
    facts(...rolloutFacts(status, now)),
    installations.length > 0 &&
      h(
        "ul",
        "rollout-hosts",
        ...installations.map((host) => hostRow(host, now)),
      ),
  );
}

export class RolloutSection {
  readonly root = h("div", "rollout-section");
  readonly #viewer: LiveViewer;
  #scopeEpoch: number;
  #reading: AbortController | undefined;
  #status: RolloutStatus | undefined;
  #problem: string | undefined;
  #readFrom = 0;

  constructor(viewer: LiveViewer) {
    this.#viewer = viewer;
    this.#scopeEpoch = viewer.state.scopeEpoch;
    this.root.hidden = true;
  }

  /** The page calls this at each change, and at least every 30 seconds. */
  update(state: LiveState, allowed: boolean): void {
    if (state.scopeEpoch !== this.#scopeEpoch) {
      this.#scopeEpoch = state.scopeEpoch;
      this.#forget();
    }
    const { now, phase } = state;
    const from = Math.max(this.#readFrom, this.#viewer.capacityFrom);
    if (allowed && phase === "live" && !this.#reading && now >= from)
      void this.#read();
    this.#render(state);
  }

  dispose(): void {
    this.#reading?.abort();
    this.#reading = undefined;
  }

  #forget(): void {
    this.dispose();
    this.#status = undefined;
    this.#problem = undefined;
    this.#readFrom = 0;
  }

  async #read(): Promise<void> {
    const reading = new AbortController();
    this.#reading = reading;
    let nextMs = readMs;
    try {
      const status = await this.#viewer.status(
        "rollout.status",
        reading.signal,
      );
      if (reading.signal.aborted) return;
      this.#status = status;
      this.#problem = undefined;
    } catch (error) {
      if (reading.signal.aborted) return;
      if (error instanceof ViewerError && error.code === "not-found") {
        this.#status = undefined;
        this.#problem = undefined;
        nextMs = unservedMs;
      } else if (this.#viewer.state.phase !== "live") nextMs = 0;
      else this.#problem = diagnostic(error, "Rollout status unavailable.");
    }
    this.#reading = undefined;
    const { state } = this.#viewer;
    this.#readFrom = state.now + nextMs;
    this.#render(state);
  }

  /** A Hub that never answered has no section: it may take part in no rollout. */
  #render({ now, phase }: LiveState): void {
    const status = this.#status;
    this.root.hidden = !status;
    const problem =
      phase === "live" ? this.#problem : "Not live. This is the last report.";
    paint(this.root, status ? [card(status, now, problem)] : []);
  }
}
