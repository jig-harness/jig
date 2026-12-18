/**
 * Replay a review case one step at a time through the dispatcher's rules for
 * a paged review: which page it may hand off next, which proposal it accepts,
 * when the walk covers the inventory and what that admits. A reference to
 * judge candidates by, not an implementation of one.
 */
import { coversReview } from "../hub-review-evidence.ts";
import { RequiredReview, staleFact } from "./review-admission.ts";
import type { Fault } from "./review-faults.ts";
import {
  digestOf,
  findingsIn,
  frameIssues,
  schemaIssues,
  targetLists,
} from "./review-frames.ts";
import { pageDigest, ReviewHub } from "./review-hub.ts";
import { expand, type Finding, nameOf } from "./review-inventory.ts";
import type {
  Binding,
  Handoff,
  Propose,
  Read,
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
import {
  type Handed,
  awaitingPerson,
  outcomesOf,
  proposalIssue,
  type Refusal,
  threadIssue,
} from "./review-proposal.ts";
import { type Proposal, ReviewWorker } from "./review-worker.ts";

type Fields = Record<string, unknown>;

interface Page {
  offset: number;
  findings: Finding[];
}

interface Launch extends Handed {
  settled: boolean;
}

interface Accepted {
  /** The thread replies its artifact drafts. */
  replies: Finding[];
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

type OrderStep = Extract<Step, { order: string }>;

const names = (findings: readonly Finding[]) => findings.map(nameOf);

class Dispatcher {
  readonly #hub: ReviewHub;
  readonly #worker: ReviewWorker;
  readonly #fault: Fault | undefined;
  readonly #startMs: number;
  #nowMs: number;
  #attempt: number;
  /** The authority generation the attempt was granted under; a later one ends it. */
  #authority: number;
  #grant: number;
  #walk: Walk | null = null;
  /** A refusal, timeout or bad proposal: this attempt advances no further. */
  #failed = false;
  readonly #launches: Launch[] = [];
  #accepted: Accepted[] = [];
  /** An accepted proposal of this attempt carries a patch. */
  #patched = false;
  #inherited = false;
  readonly #review: RequiredReview;
  /** Each thread resolved, and the evidence revision it was resolved at. */
  readonly #resolved = new Map<string, number>();
  /**
   * Each thread revision a worker answered `needs-human`, in any attempt. Only
   * a person's answer, which gives the thread a new revision, lets it go.
   */
  readonly #awaiting = new Set<string>();
  readonly #refusals: Run["refusals"] = [];
  readonly #admitted: number[] = [];
  readonly #defects: string[] = [];
  readonly #rejected: string[] = [];

  constructor(c: ReviewCase, fault: Fault | undefined) {
    this.#hub = new ReviewHub(c, fault);
    this.#worker = new ReviewWorker();
    this.#review = new RequiredReview(this.#hub, fault);
    this.#fault = fault;
    this.#startMs = Temporal.Instant.from(c.clock).epochMilliseconds;
    this.#nowMs = this.#startMs;
    this.#attempt = c.binding.attempt;
    this.#authority = c.binding.authorityGeneration;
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
        this.#review.record(step);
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

  /** Keep why a frame broke the protocol, for a case that did not expect it. */
  #refused({ code, issues = [] }: Refusal): string {
    this.#rejected.push(...issues);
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
    // A case may ask for a page the shared rules refuse; never a malformed request.
    this.#defects.push(...schemaIssues("world.read", request));
    const grant = step.grantRevision ?? this.#grant;
    const reply = this.#hub.read(request, grant, page, this.#nowMs);
    if ("code" in reply) return this.#refused(reply);
    this.#grant = grant;
    this.#check("world.snapshot", reply.frame);
    if (step.reply === "lost") return null;
    const { payload } = reply.frame;
    return this.#receivePage(
      step.reply === "truncated" ? truncatePage(payload) : payload,
    );
  }

  /** The page to resume at, in the inventory being walked unless the step names another. */
  #continuation({ at, offset, digest, total }: Read): ReviewPage | null {
    if (offset === undefined) return null;
    const walk = this.#walk;
    const inventoryDigest = digest ?? walk?.binding.inventoryDigest;
    const pageTotal = total ?? walk?.total;
    if (inventoryDigest === undefined || pageTotal === undefined)
      this.#defects.push(
        `the read at ${at}s names no inventory and total to continue`,
      );
    return {
      inventoryDigest: inventoryDigest ?? "",
      offset,
      total: pageTotal ?? 0,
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
    if (this.#walk?.binding.inventoryDigest !== inventoryDigest)
      this.#beginWalk(total);
    const findings = findingsIn(
      payload.threads,
      this.#has("drop-summaries") ? [] : payload.summaryFindings,
    );
    if (findings.length > 0)
      this.#walk?.pages.set(offset, { offset, findings });
    return null;
  }

  /** A new inventory discards the pages of the old one. */
  #beginWalk(total: number): void {
    const kept = this.#has("keep-old-pages") ? this.#walk?.pages : undefined;
    this.#walk = {
      binding: { ...this.#hub.current },
      total,
      pages: kept ?? new Map(),
    };
  }

  // Launching one worker per page.

  /** The launches of the attempt in progress. */
  #current(): Launch[] {
    return this.#inherited
      ? this.#launches
      : this.#launches.filter((l) => l.attempt === this.#attempt);
  }

  #stale(place: "handoff" | "write"): string | null {
    const walk = this.#walk?.binding;
    const bound =
      walk && !this.#has("keep-attempt-across-authority")
        ? { ...walk, authorityGeneration: this.#authority }
        : walk;
    return staleFact(bound, this.#hub, place, this.#fault);
  }

  #handoff({ order, offset }: Handoff): string | null {
    const refused = this.#roundIssue() ?? this.#nextPage(offset);
    if (refused) return refused;
    const page = this.#walk?.pages.get(offset);
    if (!page) return "page-missing";
    if (
      this.#launches.some((l) => l.order === order) &&
      !this.#has("reuse-order-id")
    )
      return "key-reused";
    this.#launch(order, page);
    return null;
  }

  /** Why this attempt can hand off no page at all. */
  #roundIssue(): string | null {
    if (this.#failed && !this.#has("continue-failed-round"))
      return "round-incomplete";
    const launches = this.#current();
    const skipped = launches.length > 0 && this.#has("next-page-skips-recheck");
    const stale = skipped ? null : this.#stale("handoff");
    if (stale) return stale;
    const digest = this.#walk?.binding.inventoryDigest;
    const spent = launches.some((l) => l.page.inventoryDigest !== digest);
    return spent && !this.#has("reuse-spent-attempt") ? "attempt-spent" : null;
  }

  /** The page before must be settled with its proposal verified, and this one must follow it. */
  #nextPage(offset: number): string | null {
    const launches = this.#current();
    const last = launches.at(-1);
    if (last && this.#open(last)) return "previous-page-open";
    const next = launches.reduce((sum, l) => sum + l.findings.length, 0);
    if (!this.#walk?.pages.has(offset)) return null;
    const misplaced =
      (offset < next && !this.#has("repeat-page")) ||
      (offset > next && !this.#has("skip-page"));
    return misplaced ? "page-out-of-order" : null;
  }

  #open({ order, settled }: Launch): boolean {
    const proposed = this.#accepted.some((a) => a.order === order);
    return (
      (!settled && !this.#has("advance-unsettled")) ||
      (!proposed && !this.#has("advance-unproposed"))
    );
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
    const { workId, attempt, evidenceRevision } = binding;
    this.#launches.push({
      order,
      workId,
      attempt,
      evidenceRevision,
      page,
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
    if (!this.#launchOf(order)) return "invalid-request";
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
    this.#authority = this.#hub.current.authorityGeneration;
    this.#failed = false;
    this.#inherited = this.#has("inherit-attempt");
    if (this.#inherited) return null;
    this.#walk = null;
    this.#accepted = [];
    this.#patched = this.#has("push-earlier-patch") && this.#patched;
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

  #receiveProposal(proposal: Proposal, launch: Launch): string | null {
    const { frame } = proposal;
    const digest = digestOf(frame);
    const seen = this.#accepted.find((a) => a.order === launch.order);
    if (seen && !this.#has("count-replay-twice"))
      return this.#retry(seen, digest);
    const refused = proposalIssue(proposal, launch, this.#fault);
    if (refused) return this.#fail(this.#refused(refused));
    for (const thread of awaitingPerson(frame.payload))
      this.#awaiting.add(nameOf(thread));
    this.#accepted.push({
      order: frame.replyTo,
      digest,
      payload: frame.payload,
      findings: outcomesOf(frame.payload),
      replies: proposal.replies,
    });
    this.#patched ||= "patchDigest" in frame.payload;
    return null;
  }

  #retry(seen: Accepted, digest: string): string | null {
    return seen.digest === digest || this.#has("accept-conflicting-retry")
      ? null
      : this.#fail("conflicting-retry");
  }

  // What the evidence admits.

  /** Every page of the walk is answered, every launch settled and none failed. */
  #complete(): boolean {
    const walk = this.#walk;
    if (!walk) return false;
    if (this.#has("accept-partial-walk")) return true;
    if (this.#failed && !this.#has("complete-failed-round")) return false;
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
        assignments: launches.map(({ order, page, findings }) => ({
          orderId: order,
          offset: page.offset,
          count: findings.length,
        })),
      },
      this.#accepted.map(({ order, payload }) => ({ replyTo: order, payload })),
    );
  }

  #reviewSatisfied(): boolean {
    return (
      (this.#has("coverage-satisfies-review") && this.#complete()) ||
      this.#review.satisfied()
    );
  }

  #write(step: Write): string | null {
    const onThread = step.kind === "reply" || step.kind === "resolve";
    const skips = (fault: Fault) => onThread && this.#has(fault);
    if (!skips("thread-write-skips-completion") && !this.#complete())
      return "review-incomplete";
    const stale = skips("thread-write-skips-recheck")
      ? null
      : this.#stale("write");
    if (stale) return stale;
    if (step.kind === "push") return this.#push();
    return step.kind === "merge" ? this.#merge() : this.#writeThread(step);
  }

  /** A push needs a patch that an accepted proposal of this attempt names. */
  #push(): string | null {
    return this.#patched || this.#has("push-without-patch")
      ? null
      : "proposal-mismatch";
  }

  #merge(): string | null {
    const pages = [...(this.#walk?.pages.values() ?? [])];
    const open = pages
      .slice(this.#has("merge-checks-last-page") ? -1 : 0)
      .flatMap((p) => p.findings)
      .some(
        (f) =>
          f.kind === "thread" &&
          (!this.#isResolved(f) || this.#awaitsPerson(f)),
      );
    if (open && !this.#has("merge-over-open-threads"))
      return "effect-forbidden";
    return this.#reviewSatisfied() ? null : "review-required";
  }

  /** A resolution counts only at the evidence revision it was recorded at. */
  #isResolved(thread: Finding): boolean {
    const at = this.#resolved.get(nameOf(thread));
    if (at === undefined) return false;
    return (
      at === this.#hub.current.evidenceRevision ||
      this.#has("merge-trusts-old-resolution")
    );
  }

  /** A worker left this thread revision for a person to answer. */
  #awaitsPerson(thread: Finding): boolean {
    return (
      this.#awaiting.has(nameOf(thread)) && !this.#has("ignore-needs-human")
    );
  }

  /**
   * A reply or resolution needs a thread the walk answered, at that revision,
   * and a reply its draft. A thread left for a person is not resolved for them.
   */
  #writeThread({ kind, target = "" }: Write): string | null {
    const answered = this.#accepted.flatMap((a) => a.findings);
    for (const thread of expand([target])) {
      const issue = threadIssue(thread, answered);
      const skipped =
        issue === "stale-revision"
          ? "write-ignores-thread-revision"
          : "write-to-any-target";
      if (issue && !this.#has(skipped)) return issue;
      if (kind === "reply" && !this.#drafted(thread))
        return "proposal-mismatch";
      if (kind !== "resolve") continue;
      if (this.#awaitsPerson(thread)) return "effect-forbidden";
      this.#resolved.set(nameOf(thread), this.#hub.current.evidenceRevision);
    }
    return null;
  }

  #drafted(thread: Finding): boolean {
    const drafts = this.#accepted.flatMap((a) => names(a.replies));
    return (
      drafts.includes(nameOf(thread)) ||
      this.#has("reply-without-draft") ||
      this.#has("write-to-any-target") ||
      this.#has("write-ignores-thread-revision")
    );
  }

  outcome(): Run {
    return {
      findings: this.#accepted.flatMap((a) => names(a.findings)),
      assignments: this.#launches.map(({ order, attempt, page, findings }) => ({
        order,
        attempt,
        offset: page.offset,
        count: findings.length,
      })),
      refusals: this.#refusals,
      covered: this.#complete() && this.#stale("write") === null,
      reviewSatisfied: this.#reviewSatisfied(),
      admittedWrites: this.#admitted,
      walked: this.#walk?.binding.inventoryDigest ?? null,
      defects: this.#defects,
      rejected: this.#rejected,
    };
  }
}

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
