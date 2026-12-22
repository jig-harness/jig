// Scope: a host's report of its attempt and a viewer's hold, stop and release,
// over a whole Hub's real listeners.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import type { ViewerReadContext } from "../../packages/hub/src/core/viewer/ports.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  holdNamed,
  issue,
  refused,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { claimedWork, repositories, WORK } from "./hub-work-result-fixture.ts";

const code = (value: string) => expect.objectContaining({ code: value });

test("a host's result gets one signed answer, however often it is sent", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { report } = await claimedWork(hub, scratch);
  await expect(report({ leaseId: "8".repeat(32) })).rejects.toEqual(
    code("lease-lost"),
  );
  await expect(report({ workId: "issue:github.com:12345:8" })).rejects.toEqual(
    code("not-found"),
  );
  // Evidence that this attempt was not claimed on.
  await expect(report({ evidenceRevision: 2 })).rejects.toEqual(
    code("stale-revision"),
  );
  const tokenLine = {
    provider: "anthropic",
    model: "sample-model",
    inputTokens: 1,
    outputTokens: 1,
    startedAtMs: 2,
    endedAtMs: 1,
  };
  await expect(
    report({
      usage: { inputTokens: 1, outputTokens: 1, tokenBreakdown: [tokenLine] },
    }),
  ).rejects.toEqual(code("invalid-request"));
  const first = await report();
  expect(first.payload).toEqual({
    workId: WORK,
    attempt: 1,
    resultKind: "terminal",
    attemptClosed: true,
    recordedAtMs: scratch.clock.now(),
  });
  scratch.advance(5_000);
  expect((await report({}, "2".repeat(32))).payload).toEqual(first.payload);
  await expect(report({ outcome: "failed" })).rejects.toEqual(
    code("key-reused"),
  );
});

test("a viewer who may operate the repository stops, holds and releases its work", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { report } = await claimedWork(hub, scratch);
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const { write: signedIn } = await signIn(hub);
  const send = (
    operation: "hold" | "stop" | "release",
    payload: object,
    headers: Record<string, string> = alice,
    listener: "feed" | "auth" = "feed",
  ) =>
    ask(
      hub,
      listener,
      `/feed/requests/${operation}`,
      headers,
      frame(`work.${operation}`, {
        workId: WORK,
        idempotencyKey: operation,
        reason: "Wrong approach",
        ...payload,
      }),
    );
  const { payload } = await tokens(hub, alice, "issue", issue("reader"));
  expect(
    await send("stop", { scope: "attempt", attempt: 1 }, bearer(payload.token)),
  ).toEqual(refused(403, "outside-scope"));
  expect(
    await send("stop", {
      scope: "attempt",
      attempt: 1,
      workId: "issue:github.com:999:7",
    }),
  ).toEqual(refused(404, "not-found"));
  const inForce = () => {
    using db = new Database(hub.config.databasePath, { readonly: true });
    return db
      .query(
        "SELECT action FROM control_request WHERE disposition IS NULL ORDER BY rowid",
      )
      .all();
  };
  expect(inForce()).toEqual([]);
  // What `jig hub work stop` sends: the token of a person's command line.
  const operator = await tokens(
    hub,
    alice,
    "issue",
    issue("operator", { capabilities: ["work.read", "work.operate"] }),
  );
  const cli = bearer(operator.payload.token);
  const stopped = await send("stop", { scope: "attempt", attempt: 1 }, cli);
  expect(stopped).toMatchObject({
    status: 200,
    payload: { state: "recorded", grantRevision: 1 },
  });
  expect(
    (await send("stop", { scope: "attempt", attempt: 1 }, signedIn, "auth"))
      .payload,
  ).toMatchObject({
    requestId: (stopped.payload as unknown as { requestId: string }).requestId,
  });
  expect(inForce()).toEqual([{ action: "stop" }]);
  // The stopped host still reports, and its report is kept.
  expect((await report({ outcome: "aborted" })).payload).toMatchObject({
    attemptClosed: true,
  });
  const { requestId } = stopped.payload as unknown as { requestId: string };
  expect(
    await send("release", {
      expectedEvidenceRevision: 1,
      holdId: holdNamed(requestId),
    }),
  ).toMatchObject({ status: 200 });
  expect(inForce()).toEqual([{ action: "release" }]);
  expect(await send("hold", { expectedEvidenceRevision: 1 })).toMatchObject({
    status: 200,
  });
  expect(inForce()).toEqual([{ action: "release" }, { action: "hold" }]);
});

test("the dashboard names the file behind a checkout refusal for viewers of its host", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories });
  const { report, signer } = await claimedWork(hub, scratch);
  const reason =
    "the workspace has task.cmd changed from its checked-out commit";
  await report({ outcome: "failed", summary: `stale-revision: ${reason}` });
  const reads = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories,
    now: scratch.clock.now,
  });
  const show = (visibleHostIds: string[]) =>
    reads["work.show"]({ workId: WORK }, {
      access: { repositories: ["sample/widgets"], visibleHostIds },
      signal: new AbortController().signal,
    } as unknown as ViewerReadContext);
  const visible = await show([signer().hostId]);
  expect(visible.ok).toBe(true);
  if (!visible.ok) return;
  expect(visible.value.row.reason).toContain(reason);
  const hidden = await show([]);
  expect(hidden.ok).toBe(true);
  if (hidden.ok) expect(hidden.value.row.reason).not.toContain("task.cmd");
});
