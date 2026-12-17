/**
 * The hub's side of a review read: the current source, the inventories frozen
 * from it, and the page or refusal each `world.read` gets.
 */
import type { Fault } from "./review-faults.ts";
import { digestOf, frameIssues, targetLists } from "./review-frames.ts";
import { expand, type Finding, nameOf } from "./review-inventory.ts";
import type { ReviewPage } from "./review-orders.ts";
import type { Refusal } from "./review-proposal.ts";
import type { Binding, Change, ReviewCase } from "./review-types.ts";

/** One inventory, its findings in byte order, as it was when first read. */
interface Frozen {
  binding: Binding;
  findings: Finding[];
  pages: number[];
}

/** The most findings one walk may hold. */
const WALK_LIMIT = 10_000;

const KINDS = ["thread", "review-body", "summary-comment"];

function byteOrder(a: Finding, b: Finding): number {
  return (
    KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
    Buffer.compare(Buffer.from(a.source), Buffer.from(b.source)) ||
    Buffer.compare(Buffer.from(a.finding), Buffer.from(b.finding))
  );
}

function numericOrder(a: Finding, b: Finding): number {
  return (
    KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) ||
    a.source.localeCompare(b.source, "en", { numeric: true }) ||
    a.finding.localeCompare(b.finding, "en", { numeric: true })
  );
}

/** One finding listed twice, at whatever revisions. */
const repeatsIdentity = (findings: readonly Finding[]): boolean =>
  new Set(findings.map((f) => nameOf({ ...f, revision: 0 }))).size !==
  findings.length;

/** The count of the page that starts at an offset, or null between boundaries. */
function pageAt(pages: readonly number[], offset: number): number | null {
  let start = 0;
  for (const count of pages) {
    if (start === offset) return count;
    start += count;
  }
  return offset === 0 ? 0 : null;
}

/** What a snapshot digest covers: the page a reader received. */
export const pageDigest = (payload: Record<string, unknown>): string =>
  digestOf([payload.reviewPage, payload.threads, payload.summaryFindings]);

export type ReadReply =
  | Refusal
  | { frame: { payload: Record<string, unknown> } & Record<string, unknown> };

export class ReviewHub {
  /** The current source, grant and policy, which every admission is checked against. */
  current: Binding;
  inScope = true;
  /** The reviewer profile in force; every case starts at revision 1. */
  reviewerProfileRevision = 1;
  #lines: string[];
  #pages: number[];
  readonly #frozen = new Map<string, Frozen>();
  readonly #expired = new Set<string>();
  readonly #fault: Fault | undefined;

  constructor(c: ReviewCase, fault: Fault | undefined) {
    this.current = { ...c.binding };
    this.#lines = c.inventory.findings;
    this.#pages = c.inventory.pages;
    this.#fault = fault;
  }

  change(step: Change): void {
    const {
      do: _do,
      at: _at,
      findings,
      pages,
      inScope,
      expired,
      reviewerProfileRevision,
      ...rest
    } = step;
    if (expired) this.#expired.add(this.current.inventoryDigest);
    this.current = { ...this.current, ...rest };
    this.#lines = findings ?? this.#lines;
    this.#pages = pages ?? this.#pages;
    this.inScope = inScope ?? this.inScope;
    this.reviewerProfileRevision =
      reviewerProfileRevision ?? this.reviewerProfileRevision;
  }

  /** Access first, then the request, then the inventory it names. */
  read(
    request: Record<string, unknown>,
    grantRevision: number,
    page: ReviewPage | null,
    nowMs: number,
  ): ReadReply {
    const denied = this.#denied(grantRevision);
    if (denied) return { code: denied };
    const issues = frameIssues("world.read", request);
    if (issues.length > 0) return { code: "invalid-request", issues };
    const frozen = page ? this.#resume(page) : this.#freeze();
    if ("code" in frozen) return frozen;
    if (
      frozen.findings.length > WALK_LIMIT &&
      this.#fault !== "serve-over-limit"
    )
      return { code: "inventory-over-limit" };
    if (
      repeatsIdentity(frozen.findings) &&
      this.#fault !== "serve-repeated-identity"
    )
      return { code: "identity-repeated" };
    return this.#serve(frozen, page?.offset ?? 0, String(request.id), nowMs);
  }

  #denied(grantRevision: number): string | null {
    if (!this.inScope && this.#fault !== "read-ignores-scope")
      return "outside-scope";
    return grantRevision !== this.current.grantRevision &&
      this.#fault !== "read-ignores-grant"
      ? "grant-stale"
      : null;
  }

  #freeze(): Frozen {
    const binding = this.current;
    const held = this.#frozen.get(binding.inventoryDigest);
    this.#expired.delete(binding.inventoryDigest);
    if (held) return held;
    const order = this.#fault === "sort-numerically" ? numericOrder : byteOrder;
    const frozen = {
      binding,
      findings: expand(this.#lines).sort(order),
      pages: this.#pages,
    };
    this.#frozen.set(binding.inventoryDigest, frozen);
    return frozen;
  }

  /** The frozen inventory a continuation names, while it is the current one. */
  #resume({
    inventoryDigest: digest,
    total,
  }: ReviewPage): Frozen | { code: string } {
    const named = this.#frozen.get(digest);
    if (this.#expired.has(digest) && this.#fault !== "serve-expired")
      return { code: "not-found" };
    if (
      digest !== this.current.inventoryDigest &&
      this.#fault !== "serve-changed-inventory"
    )
      return { code: "invalid-request" };
    const known =
      named?.findings.length === total || this.#fault === "serve-other-total";
    return named && known ? named : { code: "invalid-request" };
  }

  #serve(
    frozen: Frozen,
    offset: number,
    replyTo: string,
    nowMs: number,
  ): ReadReply {
    const count =
      pageAt(frozen.pages, offset) ??
      (this.#fault === "serve-any-offset" ? 1 : null);
    if (count === null) return { code: "invalid-request" };
    const { binding, findings } = frozen;
    const payload = {
      workId: binding.workId,
      repo: binding.repo,
      evidenceRevision: binding.evidenceRevision,
      serverTimeMs: nowMs,
      headSha: binding.headSha,
      baseSha: binding.baseSha,
      reviewPage: {
        inventoryDigest: binding.inventoryDigest,
        offset,
        total: findings.length,
      },
      ...targetLists(findings.slice(offset, offset + count)),
    };
    return {
      frame: {
        kind: "world.snapshot",
        v: 1,
        id: `page-${offset}`,
        replyTo,
        payload: { ...payload, snapshotDigest: pageDigest(payload) },
      },
    };
  }

  /** The plain thread list: it says nothing about summary findings. */
  threadsOnly(replyTo: string, nowMs: number): Record<string, unknown> {
    const { workId, repo, evidenceRevision } = this.current;
    const { threads } = targetLists(expand(this.#lines));
    return {
      kind: "world.snapshot",
      v: 1,
      id: "threads",
      replyTo,
      payload: {
        workId,
        repo,
        evidenceRevision,
        serverTimeMs: nowMs,
        snapshotDigest: digestOf(threads),
        threads,
      },
    };
  }
}
