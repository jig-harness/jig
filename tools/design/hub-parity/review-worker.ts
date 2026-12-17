/**
 * The isolated worker of a review case: it reads its targets from the
 * snapshot file alone and records one result per order, so a replay returns
 * the same bytes.
 */
import {
  digestOf,
  findingsIn,
  frameIssues,
  outcomeLists,
  ReplayError,
} from "./review-frames.ts";
import { expand, type Finding } from "./review-inventory.ts";
import type { Propose } from "./review-types.ts";

type Fields = Record<string, unknown>;

/** A `review.proposed` frame and the thread replies its artifact drafts. */
export interface Proposal {
  frame: { replyTo: string; payload: Fields } & Fields;
  replies: Finding[];
}

interface Order {
  payload: Fields;
  findings: Finding[];
  result?: Proposal;
}

const asksForAnother = ({
  findings,
  evidenceRevision,
  disposition,
  replies,
}: Propose) =>
  [findings, evidenceRevision, disposition, replies].some(
    (v) => v !== undefined,
  );

export class ReviewWorker {
  readonly #orders = new Map<string, Order>();

  receive(order: string, payload: Fields, file: Fields): void {
    this.#orders.set(order, {
      payload,
      findings: findingsIn(file.threads, file.summaryFindings),
    });
  }

  #order(id: string): Order {
    const order = this.#orders.get(id);
    if (!order) throw new ReplayError(`no order ${id} reached the worker`);
    return order;
  }

  /** The recorded result, or a new one when the step asks for something else. */
  propose(step: Propose, nowMs: number): Proposal {
    const order = this.#order(step.order);
    if (order.result && !asksForAnother(step)) return order.result;
    const replies = expand(step.replies ?? []);
    order.result = {
      frame: this.#build(step, order, replies, nowMs),
      replies,
    };
    return order.result;
  }

  #build(step: Propose, order: Order, replies: Finding[], nowMs: number) {
    const { workId, attempt, reviewPage } = order.payload;
    const { snapshot } = order.payload as {
      snapshot: { evidenceRevision: number };
    };
    const findings = step.findings ? expand(step.findings) : order.findings;
    return {
      kind: "review.proposed",
      v: 1,
      id: `reply-${step.order}`,
      replyTo: step.order,
      payload: {
        workId,
        attempt,
        evidenceRevision: step.evidenceRevision ?? snapshot.evidenceRevision,
        reviewPage,
        ...outcomeLists(findings, step.disposition ?? "deferred"),
        artifacts: [
          artifact("evidence", findings.length),
          ...(replies.length > 0 ? [replyArtifact(replies)] : []),
        ],
        usage: {
          inputTokens: 8,
          outputTokens: 3,
          tokenBreakdown: [
            {
              provider: "engine",
              model: "sample",
              stage: "review.respond",
              inputTokens: 8,
              outputTokens: 3,
              startedAtMs: nowMs - 1,
              endedAtMs: nowMs,
            },
          ],
        },
        summary: "Synthetic proposal.",
      },
    };
  }

  refuse(id: string, code: string): Fields {
    const { workId, attempt } = this.#order(id).payload;
    return {
      kind: "worker.refused",
      v: 1,
      id: `refused-${id}`,
      replyTo: id,
      payload: { workId, attempt, code, reason: "Synthetic refusal." },
    };
  }
}

const artifact = (kind: string, content: unknown) => ({
  artifactId: kind,
  kind,
  relativePath: `${kind}.json`,
  digest: digestOf(content),
  sizeBytes: JSON.stringify(content).length,
});

/** The drafted replies. A summary cannot be named here: the schema has no field for one. */
function replyArtifact(replies: Finding[]) {
  const content = {
    replies: replies.map((f) => ({
      threadId: f.source,
      threadRevision: f.revision,
      body: "Synthetic reply.",
    })),
  };
  const issues = frameIssues("replyArtifact", content);
  if (issues.length > 0) throw new ReplayError(issues.join("\n"));
  return artifact("review-reply", content);
}
