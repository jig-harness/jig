/**
 * The reference model for the hosted hub's parity cases
 * (design/hub-parity/README.md): a new, empty hub populated only from
 * explicit enrollment and authorized source observations, replayed one event
 * at a time under a controlled clock. A candidate implementation replays the
 * same case and must produce the same outcome; the comparator
 * (compare.ts) holds both against the released plugin's recorded baseline.
 */
import {
  authorizationOf,
  pinnedReruns,
  refusalKey,
  RELEASE_TASK,
  type RerunFaults,
  rerunKey,
  rerunRefusal,
  runOf,
} from "./release-rerun.ts";

/** Tasks the hub offers when work becomes eligible (design/hub-protocol/catalog.md). */
export const TASKS = [
  "pickup",
  "review.respond",
  "ci.repair",
  "conflict.resolve",
  "followup.settle",
  "duty.steward",
  "duty.epic-accept",
  "duty.red-base-check",
  "duty.labels",
  "duty.reflection",
  "duty.progress-review",
  "duty.conflict-rate-refresh",
  "duty.notice",
  RELEASE_TASK,
] as const;
export type Task = (typeof TASKS)[number];

/** The inventory workflows whose action or duty an event exercises. */
export interface Tagged {
  via?: string[];
}

/** One authorized source observation of a work item at a source revision. */
export interface Observe extends Tagged {
  type: "observe";
  at: number;
  target: string;
  item: string;
  revision: number;
  /** The numbered task attempt for this round; a new round grants the next. */
  attempt?: number;
  task: Task;
  state: "ready" | "waiting" | "done";
  blockedBy?: string[];
  hold?: boolean;
  question?: string;
  answer?: string;
}

/** A workflow exercised outside the hub, asserting its documented outcome. */
export interface Exercise extends Tagged {
  type: "exercise";
  at: number;
  workflow: string;
  duty: "result" | "duty" | "failure";
  outcome: "ok" | "failed";
  result: string;
}

export type Event =
  | Observe
  | Exercise
  | (Tagged &
      (
        | { type: "grant"; at: number; actor: string; targets: string[] }
        | { type: "fence"; at: number; writer: string }
        | {
            type: "settle";
            at: number;
            effect: string;
            outcome: "applied" | "absent";
          }
        | { type: "fleet"; at: number; state: "running" | "stopped" }
        | { type: "hub"; at: number; state: "up" | "down" }
        | { type: "lose-reply"; at: number; effect: string }
        | { type: "crash"; at: number }
        | { type: "owner"; at: number; target: string; generation: number }
        | {
            /** A counted re-run authorization (a `gates` answer or a steward record) observed while the run is at `runAttempt`. */
            type: "authorize";
            at: number;
            target: string;
            item: string;
            runId: number;
            runAttempt: number;
          }
        | {
            /** The source showing a failed run at `runAttempt`, as when the release workflow or a sent re-run moves it. */
            type: "run";
            at: number;
            target: string;
            item: string;
            runId: number;
            runAttempt: number;
          }
        | {
            type: "rerun";
            at: number;
            target: string;
            item: string;
            runId: number;
            runAttempt: number;
            ownerGeneration: number;
          }
        | {
            type: "expect";
            at: number;
            paused?: string[];
            visible?: string[];
            effects?: string[];
            refused?: string[];
          }
      ));

export interface Prior {
  writers: { id: string; targets: string[] }[];
  holds: { work: string }[];
  uncertain: { effect: string; work: string }[];
}

export interface Enrollment {
  targets: { id: string; receiver: string }[];
  grants: Record<string, string[]>;
}

/** What a system did with one history, by identity, in each compared dimension. */
export interface Outcome {
  work: { id: string; status: string }[];
  blockers: { id: string; work: string; reason: string }[];
  decisions: { id: string; state: string }[];
  receipts: { id: string; outcome: string }[];
  effects: { id: string; receiver: string; work: string }[];
}

export const DIMENSIONS = [
  "work",
  "blockers",
  "decisions",
  "receipts",
  "effects",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

/** A delivery the receiver applied; a repeated key is a duplicate effect. */
export interface Delivery {
  effect: string;
  receiver: string;
  at: number;
}

export interface Run {
  outcome: Outcome;
  deliveries: Delivery[];
  failures: string[];
}

export interface ModelInput {
  enrollment: Enrollment;
  prior?: Prior;
  events: Event[];
}

/**
 * Guards a test can break one at a time, to show the cases catch a candidate
 * that lacks them (design/hub-verification.md § How to replay a failure).
 */
export interface Faults extends RerunFaults {
  ignorePause?: boolean;
  ignoreRevision?: boolean;
  forgetOnCrash?: boolean;
  resendPossiblySent?: boolean;
  ignoreGrant?: boolean;
}

interface Item extends Observe {
  work: string;
}

/** The coordinator's grant decides where the hub may write; viewers' grants decide what they see. */
export const COORDINATOR = "coordinator";
export const VIEWER = "viewer";

class Hub {
  readonly items = new Map<string, Item>();
  readonly sent = new Map<string, "applied" | "possibly-sent">();
  readonly deliveries: Delivery[] = [];
  readonly asked = new Set<string>();
  readonly failures: string[] = [];
  readonly lostReplies = new Set<string>();
  readonly fenced = new Set<string>();
  readonly carriedHolds = new Set<string>();
  /** Possibly-sent effects, the hub's own and those the prior writer left, by key → work. */
  readonly uncertain = new Map<string, string>();
  /** The prior writer's unsettled effects, which pause their whole target. */
  readonly inherited = new Set<string>();
  /** Each target's owner lease generation; a target starts at the first. */
  readonly owners = new Map<string, number>();
  /** Each release's failed run's `authorizedReruns`, pinned by that release's latest counted authorization (release-rerun.ts). */
  readonly pins = new Map<string, number>();
  /** Each failed run's latest attempt the source showed (an authorization or a `run` observation), which the owner host reads before reserving (release-rerun.ts). */
  readonly attempts = new Map<string, number>();
  /** Each run's admitted re-run at an attempt (`runOf(target, runId)@runAttempt`) → the effect that holds its exclusivity. */
  readonly reservations = new Map<string, string>();
  /** Refused re-run requests, in order, each named once by its re-run and reason. */
  readonly refused = new Set<string>();
  grants: Record<string, Set<string>>;
  fleet: "running" | "stopped" = "running";
  up = true;
  now = 0;

  readonly enrollment: Enrollment;
  readonly prior: Prior;
  readonly faults: Faults;

  constructor(enrollment: Enrollment, prior: Prior, faults: Faults) {
    this.enrollment = enrollment;
    this.prior = prior;
    this.faults = faults;
    this.grants = Object.fromEntries(
      Object.entries(enrollment.grants).map(([actor, t]) => [
        actor,
        new Set(t),
      ]),
    );
    for (const hold of prior.holds) this.carriedHolds.add(hold.work);
    for (const u of prior.uncertain) {
      this.uncertain.set(u.effect, u.work);
      this.inherited.add(u.effect);
    }
  }

  enrolled(target: string): boolean {
    return this.enrollment.targets.some((t) => t.id === target);
  }

  receiver(target: string): string {
    const found = this.enrollment.targets.find((t) => t.id === target);
    return found ? found.receiver : "";
  }

  /** A target stays paused while a prior writer on it is unfenced or an inherited effect is unsettled. */
  paused(target: string): boolean {
    if (this.faults.ignorePause) return false;
    const writer = this.prior.writers.some(
      (w) => w.targets.includes(target) && !this.fenced.has(w.id),
    );
    const unsettled = [...this.inherited].some((effect) =>
      (this.uncertain.get(effect) ?? "").startsWith(`${target}#`),
    );
    return writer || unsettled;
  }

  observe(event: Observe): boolean {
    if (!this.enrolled(event.target)) return false;
    const work = `${event.target}#${event.item}`;
    const current = this.items.get(work);
    if (
      current &&
      !this.faults.ignoreRevision &&
      current.revision >= event.revision
    ) {
      if (
        current.revision === event.revision &&
        !sameObservation(current, event)
      )
        this.failures.push(`divergent repeat of ${work}@${event.revision}`);
      return false;
    }
    this.items.set(work, { ...event, work });
    return true;
  }

  /** Why the item cannot start now; empty when it may. */
  blockers(item: Item): string[] {
    if (item.state === "done") return [];
    return [
      ...this.authorityBlockers(item),
      ...this.sourceBlockers(item),
      ...this.availabilityBlockers(item),
    ];
  }

  authorityBlockers(item: Item): string[] {
    const reasons: string[] = [];
    if (!this.granted(item.target)) reasons.push("not-granted");
    if (this.paused(item.target)) reasons.push("paused");
    const possiblySent = [...this.uncertain.values()].includes(item.work);
    if (possiblySent && !this.faults.resendPossiblySent)
      reasons.push("uncertain");
    return reasons;
  }

  sourceBlockers(item: Item): string[] {
    const reasons = (item.blockedBy ?? [])
      .filter(
        (other) => this.items.get(`${item.target}#${other}`)?.state !== "done",
      )
      .map((other) => `blocked-by:${other}`);
    if (item.hold || this.carriedHolds.has(item.work)) reasons.push("hold");
    if (pending(item)) reasons.push("decision");
    return reasons;
  }

  /** Ready work waits while the hub or the fleet is down. */
  availabilityBlockers(item: Item): string[] {
    if (item.state !== "ready") return [];
    if (!this.up) return ["hub-down"];
    return this.fleet === "stopped" ? ["fleet-stopped"] : [];
  }

  granted(target: string): boolean {
    return (
      this.faults.ignoreGrant === true ||
      this.grants[COORDINATOR]?.has(target) === true
    );
  }

  /** Release a carried hold once the source shows it released; the obligation then lives in the source. */
  settleHolds(event: Observe): void {
    const work = `${event.target}#${event.item}`;
    if (this.carriedHolds.has(work) && event.hold === false)
      this.carriedHolds.delete(work);
  }

  /** The receiver applies every delivery it gets; a lost reply leaves the hub unsure whether it did. */
  deliver(effect: string, target: string): void {
    this.deliveries.push({
      effect,
      receiver: this.receiver(target),
      at: this.now,
    });
    if (this.lostReplies.delete(effect)) {
      this.sent.set(effect, "possibly-sent");
      this.uncertain.set(effect, workOf(effect));
      return;
    }
    this.sent.set(effect, "applied");
  }

  evaluate(): void {
    if (!this.up) return;
    for (const item of this.items.values()) {
      if (pending(item) && item.state !== "done") this.ask(item);
      this.start(item);
    }
  }

  /** Offer the item's task once per attempt; a possibly-sent offer is never repeated until settled. */
  start(item: Item): void {
    if (item.state !== "ready" || this.blockers(item).length > 0) return;
    const effect = effectKey(item.task, item.work, item.attempt);
    const prior = this.sent.get(effect);
    const resend =
      prior === "possibly-sent" && this.faults.resendPossiblySent === true;
    if (prior === undefined || resend) this.deliver(effect, item.target);
  }

  /** Pin a failed run's `authorizedReruns` to the attempt observed when an authorization is counted. */
  authorize(event: Extract<Event, { type: "authorize" }>): void {
    if (!this.enrolled(event.target)) return;
    const grant = authorizationOf(`${event.target}#${event.item}`, event.runId);
    this.pins.set(grant, pinnedReruns(event.runAttempt));
    this.observeRun(event);
  }

  /** Record a failed run's attempt the source shows; a run's attempt only grows, so a late observation never moves it back. */
  observeRun(event: Extract<Event, { type: "authorize" | "run" }>): void {
    if (!this.enrolled(event.target)) return;
    const run = runOf(event.target, event.runId);
    this.attempts.set(
      run,
      Math.max(this.attempts.get(run) ?? 1, event.runAttempt),
    );
  }

  /** Admit a re-run of one failed run while its attempt is within its pinned authorization, under the target's current owner generation, refusing the rest. */
  rerun(event: Extract<Event, { type: "rerun" }>): void {
    if (!this.enrolled(event.target)) return;
    const work = `${event.target}#${event.item}`;
    const key = rerunKey(work, event.runId, event.runAttempt);
    const release = this.items.get(work);
    const run = runOf(event.target, event.runId);
    const reservation = `${run}@${event.runAttempt}`;
    const holder = this.reservations.get(reservation);
    const reason = rerunRefusal(
      event,
      {
        release,
        authorizedReruns: this.pins.get(authorizationOf(work, event.runId)),
        currentAttempt: this.attempts.get(run) ?? 1,
        ownerGeneration: this.owners.get(event.target) ?? 1,
        held: holder !== undefined && this.sent.has(holder),
        blocked:
          release === undefined
            ? []
            : [
                ...this.authorityBlockers(release),
                ...this.sourceBlockers(release),
                ...this.availabilityBlockers(release),
              ],
      },
      this.faults,
    );
    if (reason === null) {
      this.reservations.set(reservation, key);
      this.deliver(key, event.target);
    } else this.refused.add(refusalKey(key, reason));
  }

  ask(item: Item): void {
    const decision = `${item.work}?${item.question}`;
    if (this.asked.has(decision)) return;
    if (this.authorityBlockers(item).length > 0) return;
    if (!this.up || this.fleet === "stopped") return;
    this.asked.add(decision);
    this.deliver(`duty.notice:${decision}`, item.target);
  }

  apply(event: Event): void {
    this.now = event.at;
    if (event.type === "expect") {
      this.check(event);
      return;
    }
    const handle = HANDLERS[event.type] as (hub: Hub, e: Event) => void;
    handle(this, event);
    this.evaluate();
  }

  settle(effect: string, outcome: "applied" | "absent"): void {
    if (!this.uncertain.has(effect))
      this.failures.push(`settle names no uncertain effect: ${effect}`);
    this.uncertain.delete(effect);
    this.inherited.delete(effect);
    if (outcome === "applied") this.sent.set(effect, "applied");
    else this.sent.delete(effect);
  }

  /** A crash loses nothing durable: decisions asked, effects sent and uncertain records survive. */
  crash(): void {
    this.lostReplies.clear();
    if (this.faults.forgetOnCrash) this.asked.clear();
  }

  visible(): string[] {
    const seen = this.grants[VIEWER] ?? new Set<string>();
    return [...this.items.values()]
      .filter((item) => seen.has(item.target))
      .map((item) => item.work)
      .sort((a, b) => a.localeCompare(b));
  }

  pausedTargets(): string[] {
    return this.enrollment.targets
      .map((t) => t.id)
      .filter((t) => this.paused(t))
      .sort((a, b) => a.localeCompare(b));
  }

  check(event: Extract<Event, { type: "expect" }>): void {
    const got = {
      paused: this.pausedTargets(),
      visible: this.visible(),
      effects: this.deliveries
        .map((d) => d.effect)
        .sort((a, b) => a.localeCompare(b)),
      refused: [...this.refused].sort((a, b) => a.localeCompare(b)),
    };
    for (const key of ["paused", "visible", "effects", "refused"] as const) {
      const want = event[key];
      if (want === undefined) continue;
      const sorted = [...want].sort((a, b) => a.localeCompare(b));
      if (JSON.stringify(sorted) !== JSON.stringify(got[key]))
        this.failures.push(
          `at ${event.at}s expected ${key} ${JSON.stringify(sorted)}, got ${JSON.stringify(got[key])}`,
        );
    }
  }

  outcome(): Outcome {
    const items = [...this.items.values()].filter((item) =>
      this.granted(item.target),
    );
    const status = (item: Item): string => {
      if (item.state === "done") return "done";
      if (
        this.sent.get(effectKey(item.task, item.work, item.attempt)) ===
        "applied"
      )
        return "started";
      return this.blockers(item).length > 0 ? "blocked" : "waiting";
    };
    return {
      work: items.map((item) => ({ id: item.work, status: status(item) })),
      blockers: items.flatMap((item) =>
        this.blockers(item).map((reason) => ({
          id: `${item.work}/${reason}`,
          work: item.work,
          reason,
        })),
      ),
      decisions: items
        .filter((item) => item.question)
        .map((item) => ({
          id: `${item.work}?${item.question}`,
          state: item.answer ? "answered" : "pending",
        })),
      receipts: [
        ...[...this.sent].map(([id, outcome]) => ({ id, outcome })),
        ...[...this.refused].map((id) => ({ id, outcome: "refused" })),
      ],
      effects: this.deliveries.map((d) => ({
        id: d.effect,
        receiver: d.receiver,
        work: workOf(d.effect),
      })),
    };
  }
}

type Applied = Exclude<Event, { type: "expect" }>;

/** What each event does to the hub before it re-evaluates its work. */
const HANDLERS: {
  [K in Applied["type"]]: (
    hub: Hub,
    event: Extract<Applied, { type: K }>,
  ) => void;
} = {
  observe: (hub, event) => {
    if (hub.observe(event)) hub.settleHolds(event);
  },
  grant: (hub, event) => {
    hub.grants[event.actor] = new Set(event.targets);
  },
  fence: (hub, event) => {
    if (!hub.prior.writers.some((w) => w.id === event.writer))
      hub.failures.push(`fence names no earlier writer: ${event.writer}`);
    hub.fenced.add(event.writer);
  },
  settle: (hub, event) => hub.settle(event.effect, event.outcome),
  fleet: (hub, event) => {
    hub.fleet = event.state;
  },
  hub: (hub, event) => {
    hub.up = event.state === "up";
  },
  "lose-reply": (hub, event) => {
    hub.lostReplies.add(event.effect);
  },
  crash: (hub) => hub.crash(),
  owner: (hub, event) => {
    hub.owners.set(event.target, event.generation);
  },
  authorize: (hub, event) => hub.authorize(event),
  run: (hub, event) => hub.observeRun(event),
  rerun: (hub, event) => hub.rerun(event),
  exercise: () => {
    // Exercise assertions are case evidence checked by the inventory, not hub state.
  },
};

/** An item waits on a person while its question has no answer. */
function pending(item: Observe): boolean {
  return item.question !== undefined && item.answer === undefined;
}

/** A task effect's identity: the task, its work and the numbered attempt. */
export function effectKey(task: Task, work: string, attempt = 1): string {
  return `${task}:${work}@${attempt}`;
}

/** The work an effect acts on: its key after the task, without the attempt, a re-run's run or a decision's question. */
export function workOf(effect: string): string {
  return (
    effect
      .slice(effect.indexOf(":") + 1)
      .split("?")[0]
      ?.replace(/@\d+$/, "")
      // A re-run names its run after the release's work (release-rerun.ts).
      .replace(/\/run-\d+$/, "") ?? ""
  );
}

/** Two observations at one revision must agree on everything but when they arrived. */
function sameObservation(a: Observe, b: Observe): boolean {
  const strip = ({ at: _at, via: _via, ...rest }: Observe) => {
    const { work: _work, ...fields } = rest as Observe & { work?: string };
    return JSON.stringify(
      fields,
      Object.keys(fields).sort((a, b) => a.localeCompare(b)),
    );
  };
  return strip(a) === strip(b);
}

/** Replay a case's events through a fresh hub and return what it did. */
export function runModel(input: ModelInput, faults: Faults = {}): Run {
  const hub = new Hub(
    input.enrollment,
    input.prior ?? { writers: [], holds: [], uncertain: [] },
    faults,
  );
  for (const event of input.events) hub.apply(event);
  return {
    outcome: hub.outcome(),
    deliveries: hub.deliveries,
    failures: hub.failures,
  };
}
