/**
 * Replay a review case one step at a time through the dispatcher's rules for
 * a paged review: which page it may hand off next, which proposal it accepts,
 * when the walk covers the inventory and what that admits. A reference to
 * judge candidates by, not an implementation of one.
 */
import { coversReview } from "../hub-review-evidence.ts";
import type { Fault } from "./review-faults.ts";
import {
  digestOf,
  findingsIn,
  frameIssues,
  targetLists,
} from "./review-frames.ts";
import { pageDigest, ReviewHub } from "./review-hub.ts";
import { expand, type Finding, nameOf } from "./review-inventory.ts";
import type {
  Assignment,
  Binding,
  Handoff,
  Propose,
  Read,
  Result,
  ReviewCase,
  Run,
  Step,
  Write,
} from "./review-types.ts";
import {
  readRequest,
  type ReviewPage,
  snapshotFile,
  workOrder,
} from "./review-orders.ts";
import { type Proposal, ReviewWorker } from "./review-worker.ts";

type Fields = Record<string, unknown>;

interface Page {
  offset: number;
  findings: Finding[];
}

interface Launch extends Assignment {
  findings: Finding[];
  settled: boolean;
}

interface Accepted {
  order: string;
  digest: string;
  payload: Fields;
  findings: Finding[];
}

/** One pass over one frozen inventory in one attempt. */
interface Walk {
  binding: Binding;
  total: number;
  pages: Map<number, Page>;
}

/** The facts an admission rechecks, the code each gives and the fault that skips it. */
const RECHECKS: [keyof Binding, string, Fault][] = [
  ["grantRevision", "grant-stale", "ignore-grant"],
  ["authorityGeneration", "stale-generation", "ignore-authority"],
  ["headSha", "stale-revision", "ignore-head"],
  ["baseSha", "stale-revision", "ignore-base"],
  ["policyRevision", "stale-revision", "ignore-policy"],
  ["evidenceRevision", "stale-revision", "ignore-evidence"],
];

type OrderStep = Extract<Step, { order: string }>;

const names = (findings: readonly Finding[]) => findings.map(nameOf);
const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((name, i) => name === b[i]);

class Dispatcher {
  readonly #hub: ReviewHub;
  readonly #worker: ReviewWorker;
  readonly #fault: Fault | undefined;
  readonly #startMs: number;
  #nowMs: number;
  #attempt: number;
  #grant: number;
  #walk: Walk | null = null;
  /** A refusal, timeout or bad proposal: this attempt advances no further. */
  #failed = false;
  readonly #launches: Launch[] = [];
  #accepted: Accepted[] = [];
  #inherited = false;
  readonly #results: Result[] = [];
  readonly #refusals: Run["refusals"] = [];
  readonly #admitted: number[] = [];
  readonly #defects: string[] = [];

  constructor(c: ReviewCase, fault: Fault | undefined) {
    this.#hub = new ReviewHub(c, fault);
    this.#worker = new ReviewWorker();
    this.#fault = fault;
    this.#startMs = Temporal.Instant.from(c.clock).epochMilliseconds;
    this.#nowMs = this.#startMs;
    this.#attempt = c.binding.attempt;
    this.#grant = c.binding.grantRevision;
  }

  #has = (fault: Fault): boolean => this.#fault === fault;

  /** Play one step; the code that refused it, if any, joins the outcome. */
  play(step: Step): void {
    this.#nowMs = this.#startMs + step.at * 1000;
    const code = this.#act(step);
    if (code !== null) this.#refusals.push({ at: step.at, code });
    else if (step.do === "write") this.#admitted.push(step.at);
  }

  #act(step: Step): string | null {
    switch (step.do) {
      case "read":
        return this.#read(step);
      case "change":
        this.#hub.change(step);
        return null;
      case "restart":
        return this.#restart(step.attempt);
      case "result":
        this.#results.push(this.#bound(step));
        return null;
      case "write":
        return this.#write(step);
      default:
        return this.#actOnOrder(step);
    }
  }

  #actOnOrder(step: OrderStep): string | null {
    switch (step.do) {
      case "handoff":
        return this.#handoff(step);
      case "propose":
        return this.#propose(step);
      case "settle":
        return this.#settle(step.order);
      case "refuse":
        return this.#refuse(step.order, step.code);
      case "timeout":
        this.#launchOf(step.order);
        return this.#fail("deadline-passed");
    }
  }

  #fail(code: string): string {
    this.#failed = true;
    return code;
  }

  /** A frame the model itself builds must be one the protocol accepts. */
  #check(name: Parameters<typeof frameIssues>[0], frame: unknown): void {
    this.#defects.push(...frameIssues(name, frame));
  }

  // Reading pages.

  #read(step: Read): string | null {
    if (step.projection) return this.#readThreads(step.at);
    const page = this.#continuation(step);
    const request = readRequest(step.at, this.#hub.current.workId, page);
    const grant = step.grantRevision ?? this.#grant;
    const reply = this.#hub.read(request, grant, page, this.#nowMs);
    if ("code" in reply) return reply.code;
    this.#grant = grant;
    this.#check("world.snapshot", reply.frame);
    if (step.reply === "lost") return null;
    const { payload } = reply.frame;
    return this.#receivePage(
      step.reply === "truncated" ? truncatePage(payload) : payload,
    );
  }

  /** The page to resume at, in the inventory being walked unless the step names another. */
  #continuation({ offset, digest }: Read): ReviewPage | null {
    if (offset === undefined) return null;
    const walk = this.#walk;
    return {
      inventoryDigest: digest ?? walk?.binding.inventoryDigest ?? "",
      offset,
      total: walk?.total ?? 0,
    };
  }

  #readThreads(at: number): null {
    const request = readRequest(at, this.#hub.current.workId, null, "threads");
    this.#check("world.read", request);
    this.#check(
      "world.snapshot",
      this.#hub.threadsOnly(request.id, this.#nowMs),
    );
    if (this.#has("trust-empty-threads"))
      this.#walk = {
        binding: { ...this.#hub.current },
        total: 0,
        pages: new Map(),
      };
    return null;
  }

  #receivePage(payload: Fields): string | null {
    if (
      payload.snapshotDigest !== pageDigest(payload) &&
      !this.#has("accept-truncated-page")
    )
      return "page-unverified";
    const { inventoryDigest, offset, total } = payload.reviewPage as {
      inventoryDigest: string;
      offset: number;
      total: number;
    };
    if (this.#walk?.binding.inventoryDigest !== inventoryDigest) {
      const refused = this.#beginWalk(total);
      if (refused) return refused;
    }
    const findings = findingsIn(
      payload.threads,
      this.#has("drop-summaries") ? [] : payload.summaryFindings,
    );
    if (findings.length > 0)
      this.#walk?.pages.set(offset, { offset, findings });
    return null;
  }

  /** A new inventory discards the old pages, and needs an attempt that has launched nothing. */
  #beginWalk(total: number): string | null {
    if (this.#current().length > 0 && !this.#has("reuse-spent-attempt"))
      return "attempt-spent";
    const kept = this.#has("keep-old-pages") ? this.#walk?.pages : undefined;
    this.#walk = {
      binding: { ...this.#hub.current },
      total,
      pages: kept ?? new Map(),
    };
    return null;
  }

  // Launching one worker per page.

  /** The launches of the attempt in progress. */
  #current(): Launch[] {
    return this.#inherited
      ? this.#launches
      : this.#launches.filter((l) => l.attempt === this.#attempt);
  }

  /** The first fact that changed since the walk began, as its refusal code. */
  #stale(): string | null {
    if (!this.#hub.inScope && !this.#has("ignore-scope"))
      return "outside-scope";
    const bound = this.#walk?.binding;
    if (!bound) return null;
    const changed = RECHECKS.find(
      ([field, , fault]) =>
        bound[field] !== this.#hub.current[field] && !this.#has(fault),
    );
    return changed ? changed[1] : null;
  }

  #handoff(step: Handoff): string | null {
    if (this.#failed && !this.#has("continue-failed-round"))
      return "round-incomplete";
    const stale = this.#has("handoff-skips-recheck") ? null : this.#stale();
    if (stale) return stale;
    const order = this.#nextPage(step.offset);
    if (order && !this.#has("skip-next-page-guard")) return order;
    const page = this.#walk?.pages.get(step.offset);
    if (!page) return "page-missing";
    this.#launch(step.order, page);
    return null;
  }

  /** The page before must be settled with its proposal verified, and this one must follow it. */
  #nextPage(offset: number): string | null {
    const launches = this.#current();
    const last = launches.at(-1);
    const proposed = this.#accepted.some((a) => a.order === last?.order);
    if (last && !(last.settled && proposed)) return "previous-page-open";
    const next = launches.reduce((sum, l) => sum + l.count, 0);
    const held = this.#walk?.pages.has(offset) ?? false;
    return held && offset !== next ? "page-out-of-order" : null;
  }

  #launch(order: string, { offset, findings }: Page): void {
    const walk = this.#walk;
    if (!walk) return;
    const page = {
      inventoryDigest: walk.binding.inventoryDigest,
      offset,
      total: walk.total,
    };
    const file = snapshotFile(walk.binding, page, findings, this.#nowMs);
    this.#check("snapshotFile", file);
    const binding = { ...walk.binding, attempt: this.#attempt };
    const frame = workOrder(order, binding, page, file, this.#nowMs);
    this.#check("review.respond", frame);
    this.#worker.receive(order, frame.payload, file);
    this.#launches.push({
      order,
      attempt: this.#attempt,
      offset,
      count: findings.length,
      findings,
      settled: false,
    });
  }

  #launchOf(order: string): Launch | undefined {
    const launch = this.#launches.find((l) => l.order === order);
    if (!launch) this.#defects.push(`no launch was handed ${order}`);
    return launch;
  }

  #settle(order: string): null {
    const launch = this.#launchOf(order);
    if (launch) launch.settled = true;
    return null;
  }

  #refuse(order: string, code: string): string {
    this.#check("worker.refused", this.#worker.refuse(order, code));
    return this.#fail(code);
  }

  /** A later attempt starts with nothing: no page, no outcome, no launch. */
  #restart(attempt: number): string | null {
    const open = this.#current().some((l) => !l.settled);
    if (open && !this.#has("restart-with-open-launch"))
      return "launch-unsettled";
    if (attempt <= this.#attempt)
      this.#defects.push(`attempt ${attempt} does not follow`);
    this.#attempt = attempt;
    this.#failed = false;
    this.#inherited = this.#has("inherit-attempt");
    if (this.#inherited) return null;
    this.#walk = null;
    this.#accepted = [];
    return null;
  }

  // Accepting proposals.

  #propose(step: Propose): string | null {
    const launch = this.#launchOf(step.order);
    if (!launch) return "invalid-request";
    const sent = this.#worker.propose(step, this.#nowMs);
    if (step.reply === "lost") return null;
    const closed = this.#closedTo(launch, step);
    return closed ?? this.#receiveProposal(sent, launch);
  }

  /** Why no proposal for this order can be taken now, whatever it says. */
  #closedTo(launch: Launch, step: Propose): string | null {
    // A frame cut short has no delimiter, so nothing in it can be trusted.
    if (step.reply === "truncated" && !this.#has("accept-truncated-reply"))
      return "reply-unverified";
    if (launch.attempt !== this.#attempt && !this.#has("accept-closed-attempt"))
      return "attempt-closed";
    return this.#failed && !this.#has("continue-failed-round")
      ? "round-incomplete"
      : null;
  }

  #receiveProposal(
    { frame, replies }: Proposal,
    launch: Launch,
  ): string | null {
    const digest = digestOf(frame);
    const seen = this.#accepted.find((a) => a.order === launch.order);
    if (seen && !this.#has("count-replay-twice"))
      return this.#retry(seen, digest);
    const refused = this.#proposalIssue(frame, launch, replies);
    if (refused) return this.#fail(refused);
    this.#accepted.push({
      order: frame.replyTo,
      digest,
      payload: frame.payload,
      findings: outcomesOf(frame.payload),
    });
    return null;
  }

  #retry(seen: Accepted, digest: string): string | null {
    return seen.digest === digest || this.#has("accept-conflicting-retry")
      ? null
      : this.#fail("conflicting-retry");
  }

  #proposalIssue(
    frame: Proposal["frame"],
    launch: Launch,
    replies: Finding[],
  ): string | null {
    const invalid = frameIssues("review.proposed", frame).length > 0;
    if (invalid && !this.#has("accept-invalid-frame")) return "invalid-request";
    if (
      frame.payload.evidenceRevision !== this.#walk?.binding.evidenceRevision &&
      !this.#has("accept-stale-proposal")
    )
      return "stale-revision";
    const assigned = names(launch.findings);
    if (
      !same(names(outcomesOf(frame.payload)), assigned) &&
      !this.#has("accept-partial-page")
    )
      return "partial-page";
    const stray = names(replies).some((name) => !assigned.includes(name));
    return stray && !this.#has("allow-unassigned-reply")
      ? "effect-forbidden"
      : null;
  }

  // What the evidence admits.

  /** Every page of the walk is answered and every launch settled. */
  #complete(): boolean {
    const walk = this.#walk;
    if (!walk) return false;
    if (this.#has("accept-partial-walk")) return true;
    const launches = this.#current();
    if (launches.some((l) => !l.settled) && !this.#has("ignore-open-launch"))
      return false;
    const pages = [...walk.pages.values()].sort((a, b) => a.offset - b.offset);
    const { threads, summaryFindings } = targetLists(
      pages.flatMap((p) => p.findings),
    );
    return coversReview(
      {
        workId: walk.binding.workId,
        attempt: this.#attempt,
        evidenceRevision: walk.binding.evidenceRevision,
        reviewPage: {
          inventoryDigest: walk.binding.inventoryDigest,
          total: walk.total,
        },
        threads,
        summaryFindings,
        assignments: launches.map(({ order, offset, count }) => ({
          orderId: order,
          offset,
          count,
        })),
      },
      this.#accepted.map(({ order, payload }) => ({ replyTo: order, payload })),
    );
  }

  #bound(step: Result): Result {
    const { headSha, baseSha, policyRevision } = this.#hub.current;
    const { reviewerProfileRevision } = this.#hub;
    return {
      headSha,
      baseSha,
      policyRevision,
      reviewerProfileRevision,
      ...step,
    };
  }

  /** Only a complete result for the current head, base, policy and reviewer profile. */
  #reviewSatisfied(): boolean {
    if (this.#has("coverage-satisfies-review") && this.#complete()) return true;
    const { reviewerProfileRevision } = this.#hub;
    const now = { ...this.#hub.current, reviewerProfileRevision };
    const holds =
      (
        field:
          | "headSha"
          | "baseSha"
          | "policyRevision"
          | "reviewerProfileRevision",
        f: Fault,
      ) =>
      (r: Result) =>
        r[field] === now[field] || this.#has(f);
    return this.#results.some(
      (r) =>
        (r.coverage === "complete" || this.#has("accept-partial-result")) &&
        holds("headSha", "result-ignores-head")(r) &&
        holds("baseSha", "result-ignores-base")(r) &&
        holds("policyRevision", "result-ignores-policy")(r) &&
        holds("reviewerProfileRevision", "result-ignores-profile")(r),
    );
  }

  #write({ kind, target }: Write): string | null {
    if (!this.#complete()) return "review-incomplete";
    const stale = this.#has("write-skips-recheck") ? null : this.#stale();
    if (stale) return stale;
    if (kind === "merge")
      return this.#reviewSatisfied() ? null : "review-required";
    if (kind === "push" || this.#has("write-to-summary")) return null;
    return this.#answeredThread(target) ? null : "effect-forbidden";
  }

  /** A reply or resolution needs a thread the walk answered at that revision. */
  #answeredThread(target = ""): boolean {
    const [wanted] = expand([target]);
    return (
      wanted?.kind === "thread" &&
      this.#accepted.some((a) => names(a.findings).includes(nameOf(wanted)))
    );
  }

  outcome(): Run {
    return {
      findings: this.#accepted.flatMap((a) => names(a.findings)),
      assignments: this.#launches.map(({ order, attempt, offset, count }) => ({
        order,
        attempt,
        offset,
        count,
      })),
      refusals: this.#refusals,
      covered: this.#complete() && this.#stale() === null,
      reviewSatisfied: this.#reviewSatisfied(),
      admittedWrites: this.#admitted,
      walked: this.#walk?.binding.inventoryDigest ?? null,
      defects: this.#defects,
    };
  }
}

const outcomesOf = (payload: Fields): Finding[] =>
  findingsIn(payload.threadOutcomes, payload.summaryOutcomes);

/** The page with its last finding cut off in transit. */
function truncatePage(payload: Fields): Fields {
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const summaries = list(payload.summaryFindings);
  return summaries.length > 0
    ? { ...payload, summaryFindings: summaries.slice(0, -1) }
    : { ...payload, threads: list(payload.threads).slice(0, -1) };
}

export function replayReview(c: ReviewCase, fault?: Fault): Run {
  const dispatcher = new Dispatcher(c, fault);
  for (const step of c.steps) dispatcher.play(step);
  return dispatcher.outcome();
}
