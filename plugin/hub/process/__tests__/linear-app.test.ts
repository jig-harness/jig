import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { currentMs } from "../../../shared/time.ts";
import type { OutboundRequest } from "../../core/outbound.ts";
import { linearAppOutbound } from "../linear-app.ts";

const directory = mkdtempSync(join(tmpdir(), "hub-linear-app-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const request: OutboundRequest = {
  system: "linear",
  operation: "hub.world.issue",
  repository: null,
  read: true,
  method: "POST",
  path: "/graphql",
  body: {
    query: 'query HubWorldIssue { issue(id: "issue") { id } }',
    variables: {},
  },
};
const context = () => ({
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: currentMs() + 10_000,
});
const uid = userInfo().uid;
const ledger = join(directory, "outbound.sqlite");

test("Linear endpoint and GraphQL failures do not assert entity absence", async () => {
  const tokenFile = join(directory, "test-credential");
  writeFileSync(tokenFile, "fixture", { mode: 0o600 });
  const answer = (status: number) => {
    const fetchImpl = Object.assign(
      async () =>
        Response.json(
          {
            errors: [{ message: "Entity not found" }],
          },
          { status },
        ),
      { preconnect: fetch.preconnect },
    );
    return linearAppOutbound(tokenFile, uid, ledger, fetchImpl).call(
      context(),
      request,
    );
  };
  expect(await answer(404)).toMatchObject({
    ok: false,
    failure: { code: "not-found" },
  });
  expect(await answer(200)).toMatchObject({
    ok: false,
    failure: { code: "not-found" },
  });
});

test("a missing token file retains its cause behind a generic failure reason", async () => {
  const path = join(directory, "absent-token");
  const answer = await linearAppOutbound(path, uid, ledger).call(
    context(),
    request,
  );
  expect(answer).toMatchObject({
    ok: false,
    failure: { code: "unauthorized" },
  });
  if (answer.ok) return;
  expect(answer.failure.reason).not.toContain(path);
  expect(answer.failure.cause).toBeInstanceOf(Error);
});
