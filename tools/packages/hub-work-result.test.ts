// Scope: a host's report of its attempt and a viewer's hold, stop and release,
// over a whole Hub's real listeners.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import {
  ask,
  bearer,
  browser,
  frame,
  issue,
  refused,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { claimedWork, repositoryOf, WORK } from "./hub-work-fixture.ts";

const code = (value: string) => expect.objectContaining({ code: value });

test("a host's result gets one signed answer, however often it is sent", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositoryOf });
  const { report } = await claimedWork(hub, scratch);
  await expect(report({ leaseId: "8".repeat(32) })).rejects.toEqual(
    code("lease-lost"),
  );
  await expect(report({ workId: "issue:github.com:12345:8" })).rejects.toEqual(
    code("not-found"),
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
  await using hub = await openHub(scratch, "hub", { repositoryOf });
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
    await send("stop", { scope: "attempt" }, bearer(payload.token)),
  ).toEqual(refused(403, "outside-scope"));
  expect(
    await send("stop", {
      scope: "attempt",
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
  const stopped = await send("stop", { scope: "attempt" }, cli);
  expect(stopped).toMatchObject({
    status: 200,
    payload: { state: "recorded", grantRevision: 1 },
  });
  expect(
    (await send("stop", { scope: "attempt" }, signedIn, "auth")).payload,
  ).toMatchObject({
    requestId: (stopped.payload as unknown as { requestId: string }).requestId,
  });
  expect(inForce()).toEqual([{ action: "stop" }]);
  // The stopped host still reports, and its report is kept.
  expect((await report({ outcome: "aborted" })).payload).toMatchObject({
    attemptClosed: true,
  });
  expect(await send("release", { expectedEvidenceRevision: 1 })).toMatchObject({
    status: 200,
  });
  expect(inForce()).toEqual([{ action: "release" }]);
  expect(await send("hold", { expectedEvidenceRevision: 1 })).toMatchObject({
    status: 200,
  });
  expect(inForce()).toEqual([{ action: "release" }, { action: "hold" }]);
});

test("a work ID names a repository only in the form the Hub writes", () => {
  expect(repositoryOf(WORK)).toBe("sample/widgets");
  expect(repositoryOf("pull:github.com:12345:9")).toBe("sample/widgets");
  for (const other of [
    "issue:github.com:12345",
    "issue:github.com:12345:7:8",
    "issue:github.com:54321:7",
    "issue:linear:12345:7",
    "issue:github.com:12345:07",
    "note:github.com:12345:7",
    "",
  ])
    expect(repositoryOf(other)).toBeUndefined();
});
