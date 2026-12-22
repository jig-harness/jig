// Scope: a whole Hub whose host carries an agent's questions, and Alice, who
// answers them in her browser.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { expect } from "bun:test";
import { reofferDispatches } from "../../packages/hub/src/program/dispatch.ts";
import type {
  ParkedDecision,
  ViewerInboxItem,
} from "../../packages/protocol/src/contract/entry.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { FORGE, REPO_ID } from "./hub-intake-fixture.ts";
import {
  claim,
  ISSUE,
  openOffers,
  PARTITION,
  REPO,
  type Served,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { issueAnswer } from "./hub-read-fixture.ts";
import { ask, browser, frame, terms } from "./hub-viewer-requests.ts";

export { FORGE, ISSUE, REPO, REPO_ID, WORK_ID };

export function questionOf(change: object = {}): ParkedDecision {
  return {
    schema: "parked-decision/v1",
    class: "scope",
    call: {
      id: "Q1",
      question: "Which export format should the report use?",
      options: [
        { id: "A", name: "CSV", summary: "Plain rows.", pay: ["No types."] },
        {
          id: "B",
          name: "JSON",
          summary: "Typed rows.",
          pay: ["Larger files."],
        },
      ],
      recommended: "A",
      why: "Every reader of the report opens it.",
    },
    steps: [],
    alreadyDone: "Read the exporter and its callers.",
    ...change,
  };
}

export const asked = (
  text: string,
  { call, ...rest }: ParkedDecision = questionOf(),
): ParkedDecision => ({ ...rest, call: { ...call, question: text } });

const wide = { "x-jig-hub-questions": "1" };

/** `verified` is the operator's list, which a test may change while it runs. */
export async function openQuestions(
  { verified = [] as string[], prove = true } = {},
  more: Parameters<typeof openOffers>[0] = {},
) {
  const offers = await openOffers({
    dashboardApprovalHosts: verified,
    agentQuestions: () => true,
    ...more,
  });
  const { hub, host, scratch, feed, reads, source, inTurn } = offers;
  await offers.join();
  const hostId = host.state.current().hostId;
  if (prove) verified.push(hostId);
  await hub.admin.allowViewer({ ...terms, repositories: [REPO] });
  let turn = 0;

  const next = (more: object = { questions: true }) => feed.poll(null, more);
  async function take(served: Served) {
    turn += 1;
    const leaseId = String(turn).padStart(32, "0");
    const claimed = await claim(offers, served, leaseId, 300_000);
    assert(claimed.ok, JSON.stringify(claimed));
    const [event] = served.events;
    assert(event?.kind === "work.offered");
    return { leaseId, attempt: turn, offer: event.payload };
  }
  type Taken = Awaited<ReturnType<typeof take>>;
  const report = (
    { leaseId, attempt, offer }: Taken,
    payload: object = { outcome: "asked", question: questionOf() },
  ) =>
    signedBy(host.state.current(), hub.pin, scratch.clock, "/v1/work/result", {
      kind: "work.result",
      v: 1,
      id: randomBytes(16).toString("hex"),
      payload: {
        idempotencyKey: `result-${attempt}`,
        workId: WORK_ID,
        attempt,
        leaseId,
        resultKind: "terminal",
        evidenceRevision: offer.evidenceRevision,
        completedAtMs: scratch.clock.now(),
        ...payload,
      },
    })();
  async function inbox(headers: Record<string, string> = wide) {
    const reply = await ask(
      hub,
      "feed",
      "/feed/snapshot",
      { ...(await browser(hub)), ...headers },
      frame("viewer.snapshot", { views: ["work", "inbox"] }),
    );
    expect(reply.status).toBe(200);
    return (reply.payload as unknown as { inbox: ViewerInboxItem[] }).inbox;
  }
  async function waiting() {
    const item = (await inbox()).find(
      ({ category }) => category === "needs-decision",
    );
    assert(item?.decision, "no question waits");
    return item.decision;
  }
  const send = async (payload: object, headers?: Record<string, string>) =>
    ask(
      hub,
      "feed",
      "/feed/work/answer",
      headers ?? (await browser(hub)),
      frame("work.answer", payload),
    );
  async function intent(change: object = {}) {
    const { occurrenceId, questionDigest } = await waiting();
    return {
      workId: WORK_ID,
      expectedOccurrenceId: occurrenceId,
      questionDigest,
      option: "B",
      idempotencyKey: randomBytes(8).toString("hex"),
      ...change,
    };
  }
  return {
    ...offers,
    verified,
    hostId,
    next,
    take,
    report,
    inbox,
    waiting,
    send,
    intent,
    /** Dispatch the issue, claim it and return the attempt. */
    async start() {
      await offers.dispatch(ISSUE);
      return take(await next());
    },
    /** What the pickup loop does after every change. */
    async settle() {
      await hub.hub.endQuestions();
      await reofferDispatches(
        {
          storage: hub.hub,
          inTurn,
          random: randomBytes,
          clock: { wallMs: scratch.clock.now },
        },
        source,
        new AbortController().signal,
      );
    },
    /** Read the issue again as it is now. */
    async readIssue(change: Record<string, unknown>) {
      reads.answer("JigIssue", () =>
        issueAnswer({ updatedAt: "2026-12-16T11:00:00Z", ...change }),
      );
      expect(
        await reads.refresher.refresh({ partition: PARTITION, target: TARGET }),
      ).toMatchObject({ kind: "refreshed" });
    },
    work: () => {
      const found = hub.hub.workItem(WORK_ID, [String(REPO_ID)]);
      assert(found);
      return found;
    },
  };
}

export type Questions = Awaited<ReturnType<typeof openQuestions>>;
