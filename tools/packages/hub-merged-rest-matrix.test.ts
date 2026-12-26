// Scope: every combination of two merges (#7 and #100) for one issue, in both
// orders of time, each taken over (listed author) or handed over by a person,
// each followed up or not, with and without a press before the second merge.
// Work must name the follow-up that is due, match what the Hub answers to
// Retry, and never promise a pickup-label start when a handed-over pull request
// stops automatic pickup.
import { strict as assert } from "node:assert";
import { randomBytes } from "node:crypto";
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "../../packages/protocol/src/contract/entry.ts";
import { createPickups } from "../../packages/hub/src/program/pickups.ts";
import {
  AUTHORS,
  botMerge,
  listsMerge,
  openAdoption,
} from "./hub-adoption-fixture.ts";
import { REPO_ID } from "./hub-intake-fixture.ts";
import { issueAnswer, list, PULL, REFRESHED } from "./hub-read-fixture.ts";
import {
  ISSUE_WORK,
  merged,
  PULL_WORK,
  REPO,
  show,
} from "./hub-takeover-fixture.ts";
import {
  asAlice,
  ask,
  browser,
  frame,
  refused,
  terms,
} from "./hub-viewer-requests.ts";

const LABEL = "pickup";
const RESUME = "The rest of the issue is still open.";
const GRANTED = "Another attempt is available.";
const BY_ITSELF = "With the pickup label it starts by itself.";
const FOLLOWUP_NEXT = "Its follow-up is next.";
const FOLLOWUP_DONE = "Its follow-up is done.";
const CLOSES = {
  closingIssuesReferences: list([
    { number: 12, repository: { databaseId: REPO_ID } },
  ]),
};

type On = Awaited<ReturnType<typeof openAdoption>>;
type Lease = Exclude<Awaited<ReturnType<On["claim"]>>, string>;
type Kind = "taken" | "handed";
type Follow = "done" | "due";

const pullWork = (pr: number) => PULL_WORK.replace(/:7$/, `:${pr}`);
const pullTarget = (pr: number) => ({ ...PULL, target: `["pull",${pr}]` });
const refusal = (code: string) => expect.objectContaining({ code });

async function openIssueAfterAttempt(
  terminal: "host-shutdown" | "failed" = "host-shutdown",
): Promise<On> {
  const on = await openAdoption(AUTHORS);
  await on.seedIssue();
  await on.hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "work.operate", "fleet.read"],
    fleetScope: "all",
    repositories: [REPO],
  });
  await on.look();
  await on.dispatch();
  const lease = await on.claim(ISSUE_WORK);
  assert(typeof lease === "object", String(lease));
  expect(await on.end(lease, terminal)).toMatchObject({ ok: true });
  return on;
}

async function claimed(on: On, workId = ISSUE_WORK): Promise<Lease> {
  const lease = await on.claim(workId);
  assert(typeof lease === "object", String(lease));
  return lease;
}

async function rowOf(on: On): Promise<ViewerRowUpdate> {
  const { status, payload } = await ask(
    on.hub,
    "feed",
    "/feed/work/show",
    asAlice,
    frame("work.show", { workId: ISSUE_WORK }),
  );
  expect(status).toBe(200);
  return (payload as unknown as { row: ViewerRowUpdate }).row;
}

function retry(on: On, headers: Record<string, string>, key: string) {
  const work = on.store().workItem(ISSUE_WORK, [String(REPO_ID)]);
  return ask(
    on.hub,
    "feed",
    "/feed/requests/retry",
    headers,
    frame("work.retry", {
      workId: ISSUE_WORK,
      expectedEvidenceRevision: work?.order?.evidenceRevision,
      idempotencyKey: key,
      attempt: work?.attempt?.number,
    }),
  );
}

async function mergePull(on: On, pr: number, kind: Kind) {
  on.scratch.advance(300_000);
  const common = {
    number: pr,
    databaseId: 7_000 + pr,
    url: `https://forge.example/example-owner/sample/pull/${pr}`,
    ...CLOSES,
  };
  if (kind === "taken") {
    listsMerge(on, {
      ...botMerge(on.at()),
      ...common,
      updatedAt: on.at(),
    });
    expect(await on.reads.refresher.refresh(pullTarget(pr))).toEqual(REFRESHED);
    on.scratch.advance(1_000);
    expect(await on.reads.refresher.refresh(pullTarget(pr))).toEqual(REFRESHED);
    await on.look();
    expect(on.store().isTakenOver(pullWork(pr))).toBe(true);
    return;
  }
  show(on.reads, { more: common });
  expect(await on.takeOver({ number: String(pr) })).toMatchObject({
    recorded: true,
  });
  on.scratch.advance(1_000);
  show(on.reads, { more: { ...common, ...merged } });
  expect(await on.reads.refresher.refresh(pullTarget(pr))).toEqual(REFRESHED);
}

async function followedUp(on: On, pr: number) {
  const workId = pullWork(pr);
  expect(await on.offer("offerFollowup", workId)).toMatchObject({ ok: true });
  expect(await on.complete(await claimed(on, workId))).toMatchObject({
    ok: true,
  });
}

async function pickUp(on: On) {
  on.scratch.advance(1_000);
  on.reads.answer("JigIssue", () =>
    issueAnswer({
      updatedAt: on.at(),
      labels: list([{ name: LABEL }]),
    }),
  );
  await on.seedIssue();
  await createPickups({
    storage: on.store(),
    clock: { wallMs: on.scratch.clock.now, sleep: async () => "elapsed" },
    source: on.source,
    inTurn: on.inTurn,
    label: LABEL,
    random: randomBytes,
  }).evaluate(AbortSignal.timeout(5_000));
}

interface RowCase {
  readonly order: readonly [number, number];
  readonly kind1: Kind;
  readonly kind2: Kind;
  readonly follow1: Follow;
  readonly follow2: Follow;
  readonly pressedBefore: boolean;
}

const CASES: readonly RowCase[] = (
  [
    [7, 100],
    [100, 7],
  ] as const
).flatMap((order) =>
  (["taken", "handed"] as const).flatMap((kind1) =>
    (["taken", "handed"] as const).flatMap((kind2) =>
      (["done", "due"] as const).flatMap((follow1) =>
        (["done", "due"] as const).flatMap((follow2) =>
          (follow1 === "done" ? [false, true] : [false]).map(
            (pressedBefore): RowCase => ({
              order,
              kind1,
              kind2,
              follow1,
              follow2,
              pressedBefore,
            }),
          ),
        ),
      ),
    ),
  ),
);

for (const c of CASES) {
  const [first, second] = c.order;
  const name = `#${first}(${c.kind1},${c.follow1}) then #${second}(${c.kind2},${c.follow2}), pressBefore=${c.pressedBefore ? "yes" : "no"}`;
  test(`Work matches Hub: ${name}`, async () => {
    await using on = await openIssueAfterAttempt();
    const headers = await browser(on.hub);

    await mergePull(on, first, c.kind1);
    if (c.follow1 === "done") await followedUp(on, first);
    if (c.pressedBefore) {
      expect((await retry(on, headers, "before-second")).status).toBe(200);
    }

    await mergePull(on, second, c.kind2);
    if (c.follow2 === "done") await followedUp(on, second);

    // 1. Hub ground truth for due follow-ups.
    const expectedFollowups = [
      ...(c.follow1 === "due" ? [pullWork(first)] : []),
      ...(c.follow2 === "due" ? [pullWork(second)] : []),
    ].sort();
    expect([...on.followups()].sort()).toEqual(expectedFollowups);

    // 2. Hub ground truth for Retry, pickup label and Dispatch.
    const hasHanded = c.kind1 === "handed" || c.kind2 === "handed";
    const handedDue =
      (c.kind1 === "handed" && c.follow1 === "due") ||
      (c.kind2 === "handed" && c.follow2 === "due");
    const allAdoptedDone =
      (c.kind1 !== "taken" || c.follow1 === "done") &&
      (c.kind2 !== "taken" || c.follow2 === "done");
    const hasRetrySlot = c.pressedBefore && c.kind1 === "handed";
    const restIsWanted = c.pressedBefore && c.kind1 === "taken";

    const retryAccepts = handedDue
      ? false
      : hasHanded
        ? !hasRetrySlot
        : allAdoptedDone && !restIsWanted;
    const expectedPr =
      c.follow2 === "due" ? second : c.follow1 === "due" ? first : second;
    const expectedFollowup: Follow =
      c.follow1 === "due" || c.follow2 === "due" ? "due" : "done";
    const expectedGrantedBefore =
      (hasRetrySlot && !handedDue) ||
      (!hasHanded && restIsWanted && allAdoptedDone);
    const expectedByItselfBefore = !hasHanded && restIsWanted && allAdoptedDone;

    // 3. Work detail and list views BEFORE pressing after both merges.
    const rowBefore = await rowOf(on);
    const reasonBefore = rowBefore.reason ?? "";
    expect(reasonBefore).toContain(`Pull request #${expectedPr} was merged as`);
    expect(reasonBefore).toContain(
      expectedFollowup === "due" ? FOLLOWUP_NEXT : FOLLOWUP_DONE,
    );
    expect(reasonBefore.includes(RESUME)).toBe(retryAccepts);
    expect(reasonBefore.includes(GRANTED)).toBe(expectedGrantedBefore);
    expect(reasonBefore.includes(BY_ITSELF)).toBe(expectedByItselfBefore);

    const listedBefore = on
      .store()
      .openWorkItems([String(REPO_ID)], 100, 0)
      .items.find(({ workId }) => workId === ISSUE_WORK);
    expect(listedBefore?.settled).toMatchObject({
      prNumber: expectedPr,
      followup: expectedFollowup,
    });

    // 4. Press "Resume the rest" AFTER both merges: Hub answer matches Work.
    const answer = await retry(on, headers, "after-both");
    if (retryAccepts) {
      expect(answer.status).toBe(200);
      const reasonAfter = (await rowOf(on)).reason ?? "";
      expect(reasonAfter).toContain(
        `Pull request #${expectedPr} was merged as`,
      );
      expect(reasonAfter).toContain(
        expectedFollowup === "due" ? FOLLOWUP_NEXT : FOLLOWUP_DONE,
      );
      expect(reasonAfter.includes(RESUME)).toBe(false);
      expect(reasonAfter.includes(GRANTED)).toBe(true);
      expect(reasonAfter.includes(BY_ITSELF)).toBe(!hasHanded);
      expect(await retry(on, headers, "after-both-again")).toEqual(
        refused(409, "budget-exhausted"),
      );
    } else {
      expect(answer).toEqual(refused(409, "budget-exhausted"));
    }

    // 5. Pickup label and Dispatch match what Work says.
    await pickUp(on);
    if (!hasHanded) {
      expect(await claimed(on)).toMatchObject({ attempt: 2 });
    } else {
      expect(await on.claim(ISSUE_WORK)).toBe("not offered");
      if (!handedDue) {
        await on.dispatch();
        expect(await claimed(on)).toMatchObject({ attempt: 2 });
      } else {
        await expect(on.dispatch()).rejects.toEqual(
          refusal("already-published"),
        );
      }
    }
  });
}

test("Work offers a retry for a spent issue while a listed author's follow-up is due", async () => {
  await using on = await openIssueAfterAttempt("failed");
  await mergePull(on, 7, "taken");
  await followedUp(on, 7);
  await mergePull(on, 100, "taken");

  const before = (await rowOf(on)).reason;
  expect(before).toContain("Pull request #100 was merged as");
  expect(before).toContain(FOLLOWUP_NEXT);
  const headers = await browser(on.hub);
  expect((await retry(on, headers, "after-both")).status).toBe(200);
  expect(before).toContain(RESUME);
  expect((await rowOf(on)).reason).toContain(GRANTED);
});
