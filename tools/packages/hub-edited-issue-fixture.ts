// Scope: an attempt on the running Hub that claimed an issue, finished and
// proposed its result, and a person who edits that issue meanwhile.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { join } from "node:path";
import {
  claim,
  deliver,
  ISSUE,
  LEASE,
  type Offers,
  openOffers,
  PARTITION,
  REPO,
  TARGET,
  WORK_ID,
} from "./hub-offers-fixture.ts";
import { OWNER_ID, REPO_ID } from "./hub-intake-fixture.ts";
import {
  opened,
  openLedger,
  PATCH,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { INSTANCE_ID } from "./hub-server-data.ts";
import { issueData, list, success } from "./hub-read-fixture.ts";

const BRANCH = "jig/issue-12-1";
const NATIVE = "issue_tracker: { facets: { priority: { store: native } } }";

/** The issue starts with the pickup label `ready`. */
export const issueLabels = (...names: string[]) =>
  list(names.map((name) => ({ name })));

/** The issue as GitHub answers it, with its native priority. */
export function issueRead(fields: Record<string, unknown> = {}) {
  const { priority = "High", ...rest } = fields;
  return success({
    repository: {
      databaseId: REPO_ID,
      nameWithOwner: "Example-Owner/Sample",
      owner: { databaseId: OWNER_ID },
      priorityPolicy: { text: NATIVE, isTruncated: false },
      issue: issueData({
        issueFieldValues: list([
          { field: { name: "Priority" }, name: priority },
        ]),
        labels: issueLabels("ready"),
        ...rest,
      }),
    },
  });
}

/** An attempt that claimed the issue, finished and proposed its result. */
export async function startedAttempt(addedLabel?: string) {
  const offers = await openOffers();
  const { hub, host, reads, scratch, feed } = offers;
  reads.answer("JigIssue", () => issueRead());
  await offers.join();
  const storage = new Proxy(hub.hub, {
    get: (_, key) =>
      key === "offerWork"
        ? (terms: Parameters<typeof hub.hub.offerWork>[0]) =>
            hub.hub.offerWork({
              ...terms,
              ...(addedLabel ? { addedLabel } : {}),
            })
        : Reflect.get(hub.hub, key, hub.hub),
  });
  await (addedLabel ? offers.dispatch(ISSUE, {}, storage) : offers.dispatch());
  const served = await feed.poll(null);
  expect(await claim(offers, served, LEASE, 7_200_000)).toMatchObject({
    ok: true,
  });
  const [event] = served.events;
  const enrollment = host.state.read();
  assert(event?.kind === "work.offered" && enrollment, "nothing was offered");
  const { grantRevision, evidenceRevision } = event.payload;
  const nowMs = scratch.clock.now();
  expect(
    await hub.hub.recordWorkResult({
      hostId: enrollment.hostId,
      id: "proposal",
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: WORK_ID,
        attempt: 1,
        leaseId: LEASE,
        idempotencyKey: "proposal",
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: PATCH,
        evidenceRevision,
        completedAtMs: nowMs,
      },
    }),
  ).toMatchObject({ ok: true });
  const ledger = openLedger(
    join(scratch.directory, "host"),
    INSTANCE_ID,
    scratch.clock.now,
  );
  const lease = {
    workId: WORK_ID,
    attempt: 1,
    leaseId: LEASE,
    grantRevision,
    evidenceRevision,
  };
  let opens = 0;
  return {
    offers,
    evidenceRevision,
    /** How many times the forge was asked to open the draft. */
    opens: () => opens,
    push: () =>
      ledger.perform(
        lease,
        { ...push, target: { ...push.target, repo: REPO, branch: BRANCH } },
        async () => ({ applied: pushed }),
      ),
    draft: () =>
      ledger.perform(
        lease,
        {
          ...pullRequest,
          target: { ...pullRequest.target, repo: REPO, headBranch: BRANCH },
        },
        async () => {
          opens += 1;
          return {
            applied: {
              ...opened,
              pullRequest: {
                ...opened.pullRequest,
                repo: REPO,
                headBranch: BRANCH,
              },
            },
          };
        },
      ),
    async [Symbol.asyncDispose]() {
      ledger[Symbol.dispose]();
      await offers[Symbol.asyncDispose]();
    },
  };
}

let edits = 0;
/** A person changes the issue, and the Hub reads it again. */
export async function edit(offers: Offers, fields: Record<string, unknown>) {
  edits += 1;
  const updatedAt = `2026-12-16T13:${String(edits % 60).padStart(2, "0")}:00Z`;
  offers.reads.answer("JigIssue", () => issueRead({ updatedAt, ...fields }));
  await deliver(offers);
  expect(
    await offers.reads.refresher.refresh(
      { partition: PARTITION, target: TARGET },
      AbortSignal.timeout(5_000),
    ),
  ).toMatchObject({ kind: "refreshed" });
}

/** What GitHub says of a closed issue. */
export const CLOSED = {
  state: "CLOSED",
  stateReason: "COMPLETED",
  closedAt: "2026-12-16T12:59:00Z",
};
