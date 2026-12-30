import { expect, mock, test } from "bun:test";
import {
  HEALTH_STALL_PATH,
  isHealthStallReply,
} from "@jig/protocol/health-stall";
import { refuse, succeed, type ViewerAccess } from "../../core/viewer/ports.ts";
import { RequestRefusal } from "../../server/refusal.ts";
import { routesAt, selectRoute } from "../../server/routes.ts";
import type { HubRequest } from "../../server/types.ts";
import { healthStallHandler } from "../health-stall.ts";

const now = 1_800_000_000_000;
const operator: ViewerAccess = {
  instanceId: "hub",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  grantRevision: 7,
  grantExpiresAtMs: now + 60_000,
  scopeDigest: `sha256:${"a".repeat(64)}`,
  repositories: [],
  capabilities: ["work.read", "health.read", "work.operate"],
  fleetScope: "all",
  teamIds: [],
  visibleHostIds: [],
};

const request = (access: ViewerAccess): HubRequest => ({
  instanceId: access.instanceId,
  listener: "feed",
  method: "POST",
  path: HEALTH_STALL_PATH,
  remoteAddress: "127.0.0.1",
  principal: {
    kind: "front",
    id: access.principalId,
    capabilities: access.capabilities,
    session: { access, authenticatedAtMs: now },
  },
  deadlineAtMs: now + 100,
  passed: () => false,
  signal: new AbortController().signal,
  query: "",
  recoveryEpoch: 1,
  message: { kind: "health.stall", v: 1, id: "ask", payload: {} },
  rawBody: new Uint8Array(),
});

const stall = { name: "round-offers", milliseconds: 712, rows: 87, bytes: 42 };

test("the worst pause reply carries only the operation name and counts", async () => {
  const worst = mock(() => ({ ...stall, discarded: "private detail" }));
  const { "health.stall": read } = healthStallHandler({
    hub: { ready: async () => true },
    viewers: { verifyAccess: () => succeed(undefined) },
    now: () => now,
    worst,
  });
  const { message } = await read(request(operator));
  expect(isHealthStallReply(message)).toBe(true);
  expect(message).toMatchObject({ payload: { worst: stall } });
  expect(worst).toHaveBeenCalledTimes(1);
});

test("a narrower, read-only, service, or stale grant cannot read hub pauses", async () => {
  const worst = mock(() => stall);
  const verifyAccess = mock(() => succeed(undefined));
  const { "health.stall": read } = healthStallHandler({
    hub: { ready: async () => true },
    viewers: { verifyAccess },
    now: () => now,
    worst,
  });
  for (const grant of [
    { ...operator, fleetScope: "owned" as const },
    { ...operator, principalKind: "service" as const },
    { ...operator, capabilities: ["work.read", "health.read"] as const },
    { ...operator, capabilities: ["work.operate"] as const },
  ]) {
    expect(
      await Promise.resolve()
        .then(() => read(request(grant)))
        .catch((error: unknown) => error),
    ).toMatchObject({
      failure: { code: "outside-scope" },
    });
  }
  verifyAccess.mockImplementationOnce(() =>
    refuse("grant-changed", "The grant changed."),
  );
  expect(
    await Promise.resolve()
      .then(() => read(request(operator)))
      .catch((error: unknown) => error),
  ).toMatchObject({
    failure: { code: "grant-changed" },
  });
  expect(worst).not.toHaveBeenCalled();
});

test("the pause read is a browser operation on both dashboard listeners", () => {
  const { path, principal } = request(operator);
  const message = { kind: "health.stall", v: 1, id: "ask", payload: {} };
  for (const listener of ["feed", "auth"] as const) {
    const candidates = routesAt(listener, path, "POST");
    expect(
      selectRoute(candidates, principal, path, message, new Set()).name,
    ).toBe("health.stall");
    expect(() =>
      selectRoute(
        candidates,
        { kind: "bearer", id: "viewer", capabilities: operator.capabilities },
        path,
        message,
        new Set(),
      ),
    ).toThrow(new RequestRefusal("outside-scope"));
    expect(() =>
      selectRoute(
        candidates,
        principal,
        path,
        { ...message, payload: { since: 0 } },
        new Set(),
      ),
    ).toThrow(new RequestRefusal("invalid-request"));
  }
  expect(() => routesAt("host", path, "POST")).toThrow(
    new RequestRefusal("not-found"),
  );
});
