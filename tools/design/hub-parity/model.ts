/**
 * The reference model for the hosted hub's parity cases
 * (design/hub-parity/README.md): a new, empty hub populated only from
 * explicit enrollment and authorized source observations, replayed one event
 * at a time under a controlled clock. A candidate implementation replays the
 * same case and must produce the same outcome; the comparator
 * (compare.ts) holds both against the released plugin's recorded baseline.
 */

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
  "duty.notice",
] as const;
export type Task = (typeof TASKS)[number];

/** One authorized source observation of a work item at a source revision. */
export interface Observe {
  type: "observe";
  at: number;
  target: string;
  item: string;
  revision: number;
  task: Task;
  state: "ready" | "waiting" | "done";
  blockedBy?: string[];
  hold?: boolean;
  question?: string;
  answer?: string;
}

export type Event =
  | Observe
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
  | {
      type: "expect";
      at: number;
      paused?: string[];
      visible?: string[];
      effects?: string[];
    };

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
export interface Faults {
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

  observe(event: Observe): void {
    if (!this.enrolled(event.target)) return;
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
      return;
    }
    this.items.set(work, { ...event, work });
  }

  blockers(item: Item): string[] {
    const reasons: string[] = [];
    if (item.state === "done") return reasons;
    if (!this.granted(item.target)) reasons.push("not-granted");
    if (this.paused(item.target)) reasons.push("paused");
    for (const other of item.blockedBy ?? []) {
      const blocking = this.items.get(`${item.target}#${other}`);
      if (blocking?.state !== "done") reasons.push(`blocked-by:${other}`);
    }
    if (item.hold || this.carriedHolds.has(item.work)) reasons.push("hold");
    if (item.question && !item.answer) reasons.push("decision");
    if (
      !this.faults.resendPossiblySent &&
      [...this.uncertain.values()].includes(item.work)
    )
      reasons.push("uncertain");
    if (item.state !== "ready") return reasons;
    if (!this.up) reasons.push("hub-down");
    else if (this.fleet === "stopped") reasons.push("fleet-stopped");
    return reasons;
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
      const reasons = this.blockers(item);
      if (item.question && !item.answer) this.ask(item);
      if (item.state !== "ready" || reasons.length > 0) continue;
      const effect = `${item.task}:${item.work}`;
      const prior = this.sent.get(effect);
      if (prior === "applied") continue;
      if (prior === "possibly-sent" && !this.faults.resendPossiblySent)
        continue;
      this.deliver(effect, item.target);
    }
  }

  ask(item: Item): void {
    const decision = `${item.work}?${item.question}`;
    if (this.asked.has(decision)) return;
    if (!this.granted(item.target) || this.paused(item.target)) return;
    this.asked.add(decision);
    this.deliver(`duty.notice:${item.work}`, item.target);
  }

  apply(event: Event): void {
    this.now = event.at;
    switch (event.type) {
      case "observe":
        this.observe(event);
        this.settleHolds(event);
        break;
      case "grant":
        this.grants[event.actor] = new Set(event.targets);
        break;
      case "fence":
        this.fenced.add(event.writer);
        break;
      case "settle":
        this.uncertain.delete(event.effect);
        this.inherited.delete(event.effect);
        if (event.outcome === "applied") this.sent.set(event.effect, "applied");
        else this.sent.delete(event.effect);
        break;
      case "fleet":
        this.fleet = event.state;
        break;
      case "hub":
        this.up = event.state === "up";
        break;
      case "lose-reply":
        this.lostReplies.add(event.effect);
        break;
      case "crash":
        this.crash();
        break;
      case "expect":
        this.check(event);
        return;
    }
    this.evaluate();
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
      .sort();
  }

  pausedTargets(): string[] {
    return this.enrollment.targets
      .map((t) => t.id)
      .filter((t) => this.paused(t))
      .sort();
  }

  check(event: Extract<Event, { type: "expect" }>): void {
    const got = {
      paused: this.pausedTargets(),
      visible: this.visible(),
      effects: this.deliveries.map((d) => d.effect).sort(),
    };
    for (const key of ["paused", "visible", "effects"] as const) {
      const want = event[key];
      if (want === undefined) continue;
      const sorted = [...want].sort();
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
      if (this.sent.get(`${item.task}:${item.work}`) === "applied")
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
      receipts: [...this.sent].map(([id, outcome]) => ({ id, outcome })),
      effects: this.deliveries.map((d) => ({
        id: d.effect,
        receiver: d.receiver,
        work: workOf(d.effect),
      })),
    };
  }
}

function workOf(effect: string): string {
  return effect.slice(effect.indexOf(":") + 1);
}

/** Two observations at one revision must agree on everything but when they arrived. */
function sameObservation(a: Observe, b: Observe): boolean {
  const strip = ({ at: _at, ...rest }: Observe) => {
    const { work: _work, ...fields } = rest as Observe & { work?: string };
    return JSON.stringify(fields, Object.keys(fields).sort());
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
