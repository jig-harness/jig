// Scope: viewers of a whole Hub over its real listeners: a person behind the
// trusted front, a browser session, and scoped CLI, MCP and service tokens.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import { createWorkRequests } from "../../packages/hub/src/core/viewer/work-requests.ts";
import {
  frontPrincipal,
  namedViewer,
  viewerName,
} from "../../packages/hub/src/identity/viewer-names.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
  ORIGIN,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ALICE = "front:alice@example.com";
const asAlice = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "Alice@Example.com",
};
const terms = {
  viewer: ALICE,
  capabilities: ["work.read", "work.operate"],
  repositories: ["sample/widgets"],
  fleetScope: "none",
  lifetimeMs: 90 * DAY,
  actor: "operator",
} as const;

/** Every field an assertion reads by name. Each reply has some of them. */
interface Payload {
  readonly csrfToken: string;
  readonly scopeDigest: string;
  readonly token: string;
  readonly tokenId: string;
  readonly page: { readonly nextCursor: string };
}

interface Answer {
  readonly status: number;
  readonly cookie: string | null;
  readonly payload: Payload;
}

async function ask(
  hub: TestHub,
  listener: "feed" | "auth",
  path: string,
  headers: Record<string, string>,
  message?: object,
): Promise<Answer> {
  const origin = hub.listeners[listener]?.origin;
  const response = await fetch(`${origin}${path}`, {
    method: path === "/auth/me" ? "GET" : "POST",
    headers: {
      ...(message ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(message ? { body: JSON.stringify(message) } : {}),
  });
  const reply = (await response.json()) as Payload & { payload?: Payload };
  return {
    status: response.status,
    cookie: response.headers.get("set-cookie"),
    payload: reply.payload ?? reply,
  };
}

const frame = (kind: string, payload: object) => ({
  kind,
  v: 1,
  id: "request",
  payload,
});

const hello = (
  hub: TestHub,
  headers: Record<string, string>,
  clientKind = "browser",
  listener: "feed" | "auth" = "feed",
) =>
  ask(
    hub,
    listener,
    "/feed/hello",
    headers,
    frame("viewer.hello", { clientKind, protocolVersions: [1] }),
  );

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

const issue = (key: string, changed: object = {}) =>
  frame("viewer.token.issue", {
    idempotencyKey: key,
    label: "laptop",
    tokenClass: "human-cli",
    capabilities: ["work.read"],
    ttlMs: HOUR,
    ...changed,
  });

const tokens = (
  hub: TestHub,
  headers: Record<string, string>,
  operation: "issue" | "refresh" | "list" | "revoke",
  message: object,
) => ask(hub, "feed", `/feed/tokens/${operation}`, headers, message);

/** Alice in her browser, with what a write needs besides the front's proof. */
async function browser(hub: TestHub, proof: Record<string, string> = asAlice) {
  const { payload } = await hello(hub, proof);
  return { ...proof, Origin: ORIGIN, "X-Jig-Csrf": payload.csrfToken };
}

const principalOfAlice = "front:alice:40example.com";

/** Alice's browser after signing in, with what its page read from `/auth/me`. */
async function signIn(hub: TestHub) {
  const { token } = await hub.viewers.openSession(principalOfAlice);
  const cookie = { Cookie: `__Host-jig_session=${token}` };
  const { payload } = await ask(hub, "auth", "/auth/me", cookie);
  return {
    cookie,
    write: { ...cookie, Origin: ORIGIN, "X-Jig-Csrf": payload.csrfToken },
  };
}

const refused = (status: number, code: string) =>
  expect.objectContaining({
    status,
    payload: expect.objectContaining({ code }),
  });

test("the front's proof and the viewer's grant open a scoped browser session", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  expect(await hello(hub, asAlice)).toEqual(refused(403, "outside-scope"));
  await hub.admin.allowViewer(terms);
  const { status, payload } = await hello(hub, asAlice);
  expect(status).toBe(200);
  expect(payload).toMatchObject({
    instanceId: "hub",
    principalId: "front:alice:40example.com",
    principalKind: "human",
    capabilities: ["work.operate", "work.read"],
    grantRevision: 1,
    grantExpiresAtMs: scratch.clock.now() + 90 * DAY,
    fleetScope: "none",
  });
  expect(payload.scopeDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
  for (const headers of [
    { ...asAlice, "x-jig-front-secret": "g".repeat(32) },
    { "x-jig-front-secret": FRONT_SECRET },
    { "x-jig-viewer": "alice@example.com" },
    { ...asAlice, "x-jig-viewer": "github:1" },
    { ...asAlice, "x-jig-viewer": "service:alice" },
  ])
    expect(await hello(hub, headers)).toEqual(refused(401, "unauthorized"));
  // Only the feed listener stands behind the front.
  expect(await hello(hub, asAlice, "browser", "auth")).toEqual(
    refused(401, "unauthorized"),
  );
  scratch.advance(90 * DAY);
  expect(await hello(hub, asAlice)).toEqual(refused(403, "grant-stale"));
});

test("two identities of a front never share a principal", () => {
  const names = ["a@b", "a:40b", "a/b", "a b", "é", "a:b"].map(frontPrincipal);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(/^[A-Za-z0-9._:/-]{1,128}$/);
  expect(frontPrincipal(" A@B ")).toBe(frontPrincipal("a@b"));
  for (const name of ["", "  ", "oidc:1", "front:a", "x".repeat(129)])
    expect(frontPrincipal(name)).toBeUndefined();
  // The name in the administrator's list is the one the commands take.
  for (const name of ["front:a:40b@é", "front:a/b", "service:a:40b"])
    expect(viewerName(namedViewer(name)?.principalId ?? "")).toBe(name);
});

test("a browser changes nothing without its origin and synchronizer token", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({ ...terms, viewer: "front:bob" });
  const alice = await browser(hub);
  const bob = await browser(hub, { ...asAlice, "x-jig-viewer": "bob" });
  for (const changed of [
    { Origin: "https://other.example.test" },
    { "X-Jig-Csrf": bob["X-Jig-Csrf"] },
  ])
    expect(
      await tokens(hub, { ...alice, ...changed }, "issue", issue("one")),
    ).toEqual(refused(403, "csrf-failed"));
  expect(await tokens(hub, asAlice, "issue", issue("one"))).toEqual(
    refused(403, "csrf-failed"),
  );
  expect(hub.admin.viewers()).toMatchObject([{ tokens: [] }, { tokens: [] }]);
  expect(await tokens(hub, alice, "issue", issue("one"))).toMatchObject({
    status: 200,
  });
});

test("a scoped token lives within its class, its scope and its time", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  for (const [changed, code, status] of [
    [{ capabilities: ["fleet.admin"] }, "outside-scope", 403],
    [{ repositories: ["sample/other"] }, "outside-scope", 403],
    [{ tokenClass: "service-read" }, "outside-scope", 403],
    [{ ttlMs: DAY + 1 }, "invalid-request", 400],
  ] as const)
    expect(await tokens(hub, alice, "issue", issue("wide", changed))).toEqual(
      refused(status, code),
    );
  const { payload } = await tokens(hub, alice, "issue", issue("one"));
  expect(await tokens(hub, alice, "issue", issue("one"))).toEqual(
    refused(409, "key-reused"),
  );
  const cli = bearer(payload.token);
  expect(await hello(hub, cli, "cli")).toMatchObject({
    status: 200,
    payload: {
      capabilities: ["work.read"],
      grantExpiresAtMs: scratch.clock.now() + HOUR,
    },
  });
  // A stolen token cannot mint another one, and an MCP client is not a CLI.
  expect(await tokens(hub, cli, "issue", issue("two"))).toEqual(
    refused(403, "outside-scope"),
  );
  expect(
    await ask(hub, "feed", "/mcp", cli, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "hub_hello", arguments: {} },
    }),
  ).toEqual(refused(403, "outside-scope"));
  // The secret is nowhere on disk, and the token outlives a restart.
  await hub.restart();
  for (const suffix of ["", "-wal"])
    expect(
      readFileSync(hub.config.databasePath + suffix).includes(payload.token),
    ).toBe(false);
  expect(await hello(hub, cli, "cli")).toMatchObject({ status: 200 });
  scratch.advance(HOUR);
  expect(await hello(hub, cli, "cli")).toEqual(refused(401, "token-revoked"));
});

test("a refreshed token replaces the old one, and a revoked one is refused at once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const { payload: first } = await tokens(hub, alice, "issue", issue("one"));
  const refresh = frame("viewer.token.refresh", {
    idempotencyKey: "refresh",
    tokenId: first.tokenId,
  });
  const { payload: second } = await tokens(hub, alice, "refresh", refresh);
  const held = [first, second].map(({ token }) => bearer(token));
  for (const token of held)
    expect(await hello(hub, token, "cli")).toMatchObject({ status: 200 });
  scratch.advance(60_000);
  expect(
    await Promise.all(held.map((token) => hello(hub, token, "cli"))),
  ).toEqual([
    refused(401, "token-revoked"),
    expect.objectContaining({ status: 200 }),
  ]);
  const revoke = frame("viewer.token.revoke", {
    idempotencyKey: "revoke",
    tokenId: second.tokenId,
  });
  for (const alreadyRevoked of [false, true])
    expect(await tokens(hub, alice, "revoke", revoke)).toMatchObject({
      payload: { tokenId: second.tokenId, alreadyRevoked },
    });
  for (const token of held)
    expect(await hello(hub, token, "cli")).toEqual(
      refused(401, "token-revoked"),
    );
  expect(
    await tokens(hub, alice, "list", frame("viewer.token.list", {})),
  ).toMatchObject({
    payload: {
      items: expect.arrayContaining([
        expect.objectContaining({ tokenId: first.tokenId }),
        expect.objectContaining({ tokenId: second.tokenId }),
      ]),
    },
  });
});

test("a viewer holds at most twenty tokens, however many it asks for at once", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const signal = AbortSignal.timeout(10_000);
  const session = {
    principalId: "front:alice:40example.com",
    grantRevision: 1,
    authenticatedAtMs: scratch.clock.now(),
  };
  const asked = await Promise.all(
    Array.from({ length: 22 }, (_, index) =>
      hub.viewers.tokens.issue(
        { session },
        {
          idempotencyKey: `key-${index}`,
          label: "laptop",
          tokenClass: "human-cli",
          capabilities: ["work.read"],
          ttlMs: HOUR,
        },
        signal,
      ),
    ),
  );
  expect(asked.filter(({ ok }) => ok)).toHaveLength(20);
  expect(asked.at(-1)).toMatchObject({ ok: false, code: "rate-limited" });
});

test("an administrator issues and revokes tokens, also for a service", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer({ ...terms, viewer: "service:report" });
  const request = {
    viewer: "service:report",
    tokenClass: "service-read",
    label: "report",
    lifetimeMs: HOUR,
  } as const;
  await expect(
    hub.admin.issueToken({ ...request, tokenClass: "human-cli" }),
  ).rejects.toEqual(
    expect.objectContaining({
      failure: expect.objectContaining({ code: "outside-scope" }),
    }),
  );
  const { token, tokenId } = await hub.admin.issueToken(request);
  // A service never operates on work, whatever it was granted.
  expect(await hello(hub, bearer(token), "cli")).toMatchObject({
    payload: { principalKind: "service", capabilities: ["work.read"] },
  });
  expect(hub.admin.viewers()).toMatchObject([
    { principalId: "service:report", tokens: [{ tokenId, label: "report" }] },
  ]);
  for (const alreadyRevoked of [false, true])
    expect(await hub.admin.revokeToken({ tokenId })).toMatchObject({
      alreadyRevoked,
    });
  expect(await hello(hub, bearer(token), "cli")).toEqual(
    refused(401, "token-revoked"),
  );
});

test("a session cookie opens the auth listener until the person signs out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const principalId = "front:alice:40example.com";
  await expect(hub.viewers.openSession("front:nobody")).rejects.toThrow();
  const signIn = async () => {
    const { token } = await hub.viewers.openSession(principalId);
    const cookie = { Cookie: `__Host-jig_session=${token}` };
    const { payload } = await ask(hub, "auth", "/auth/me", cookie);
    expect(payload).toMatchObject({
      principalId,
      grantRevision: 1,
      capabilities: ["work.operate", "work.read"],
    });
    const write = {
      ...cookie,
      Origin: ORIGIN,
      "X-Jig-Csrf": payload.csrfToken,
    };
    return { cookie, write };
  };
  const me = (cookie: Record<string, string>) =>
    ask(hub, "auth", "/auth/me", cookie);
  const one = await signIn();
  const two = await signIn();
  const three = await signIn();
  expect(await hello(hub, one.write, "browser", "auth")).toMatchObject({
    status: 200,
  });
  // A cookie is nothing to the listener behind the front.
  expect(await hello(hub, one.cookie)).toEqual(refused(401, "unauthorized"));
  const crossed = { ...one.cookie, Origin: ORIGIN };
  expect(
    await ask(hub, "auth", "/auth/logout", {
      ...crossed,
      "X-Jig-Csrf": two.write["X-Jig-Csrf"],
    }),
  ).toEqual(refused(403, "csrf-failed"));
  const left = await ask(hub, "auth", "/auth/logout", one.write);
  expect(left).toMatchObject({ status: 200 });
  expect(left.cookie).toStartWith("__Host-jig_session=; Max-Age=0;");
  expect(await me(one.cookie)).toEqual(refused(401, "unauthorized"));
  expect(await me(two.cookie)).toMatchObject({ status: 200 });
  await ask(hub, "auth", "/auth/logout-all", two.write);
  for (const { cookie } of [two, three])
    expect(await me(cookie)).toEqual(refused(401, "unauthorized"));
  const last = await signIn();
  scratch.advance(12 * HOUR);
  expect(await me(last.cookie)).toEqual(refused(401, "unauthorized"));
});

test.each(["/auth/logout", "/auth/logout-all"])(
  "%s signs out after a grant change and after the grant ran out, and never for another site",
  async (path) => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    await hub.admin.allowViewer(terms);
    const me = (cookie: Record<string, string>) =>
      ask(hub, "auth", "/auth/me", cookie);
    // The browser adds the cookie to another site's request. That site can set
    // no other `Origin`, and can read no token of this session.
    const refuseOtherSites = async (
      { cookie, write }: Awaited<ReturnType<typeof signIn>>,
      other: Awaited<ReturnType<typeof signIn>>,
    ) => {
      const { Origin: _origin, ...withoutOrigin } = write;
      for (const headers of [
        { ...write, Origin: "https://other.example.test" },
        { ...write, Origin: "null" },
        withoutOrigin,
        { ...cookie, Origin: ORIGIN },
        { ...write, "X-Jig-Csrf": other.write["X-Jig-Csrf"] },
      ])
        expect(await ask(hub, "auth", path, headers)).toEqual(
          refused(403, "csrf-failed"),
        );
    };
    const changed = await signIn(hub);
    const other = await signIn(hub);
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read"],
      lifetimeMs: HOUR,
    });
    await refuseOtherSites(changed, other);
    expect(await me(changed.cookie)).toMatchObject({ status: 200 });
    const left = await ask(hub, "auth", path, changed.write);
    expect(left).toMatchObject({ status: 200 });
    expect(left.cookie).toStartWith("__Host-jig_session=; Max-Age=0;");
    expect(await me(changed.cookie)).toEqual(refused(401, "unauthorized"));

    const expired = await signIn(hub);
    const another = await signIn(hub);
    scratch.advance(HOUR);
    // The session is still open, and good for nothing but signing out.
    expect(await me(expired.cookie)).toEqual(refused(403, "grant-stale"));
    const write = frame("viewer.token.list", {});
    expect(
      await ask(hub, "auth", "/feed/tokens/list", expired.write, write),
    ).toEqual(refused(403, "grant-stale"));
    await refuseOtherSites(expired, another);
    expect(await ask(hub, "auth", path, expired.write)).toMatchObject({
      status: 200,
    });
    expect(await me(expired.cookie)).toEqual(refused(401, "unauthorized"));
    expect(await me(another.cookie)).toEqual(
      path === "/auth/logout"
        ? refused(403, "grant-stale")
        : refused(401, "unauthorized"),
    );
  },
);

test("a token with no capability left is refused by name and logs no defect", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const before = await browser(hub);
  const { payload } = await tokens(hub, before, "issue", issue("one"));
  const cli = bearer(payload.token);
  await hub.admin.allowViewer({ ...terms, capabilities: ["health.read"] });
  using defects = spyOn(console, "error");
  expect(await hello(hub, cli, "cli")).toEqual(refused(403, "outside-scope"));
  // Nor is it replaced by a token that could do nothing either.
  const alice = await browser(hub);
  expect(
    await tokens(hub, alice, "refresh", refreshOf(payload.tokenId, "two")),
  ).toEqual(refused(403, "outside-scope"));
  expect(defects).not.toHaveBeenCalled();
  // Whoever holds it can still end it.
  expect(
    await tokens(hub, cli, "revoke", revokeOf(payload.tokenId)),
  ).toMatchObject({ status: 200 });
});

test.each(["viewer", "administrator"])(
  "a %s who revokes a token ends the grace of every token it replaced",
  async (by) => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub");
    await hub.admin.allowViewer(terms);
    const alice = await browser(hub);
    const { payload } = await tokens(hub, alice, "issue", issue("0"));
    const chain = [payload];
    for (const key of ["1", "2", "3"]) {
      const { tokenId } = chain.at(-1) ?? payload;
      const next = await tokens(hub, alice, "refresh", refreshOf(tokenId, key));
      chain.push(next.payload);
    }
    const { payload: apart } = await tokens(hub, alice, "issue", issue("4"));
    const statuses = () =>
      Promise.all(
        [...chain, apart].map(
          async ({ token }) => (await hello(hub, bearer(token), "cli")).status,
        ),
      );
    expect(await statuses()).toEqual([200, 200, 200, 200, 200]);
    const { tokenId } = chain.at(-1) ?? payload;
    if (by === "viewer") await tokens(hub, alice, "revoke", revokeOf(tokenId));
    else await hub.admin.revokeToken({ tokenId });
    expect(await statuses()).toEqual([401, 401, 401, 401, 200]);
  },
);

/** The work a viewer's request changes, with the Hub's own grant check. */
function workRequests(hub: TestHub) {
  using db = new Database(hub.config.databasePath);
  db.run(
    "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,next_due,remaining,eligibility) VALUES ('work','work-7','work-7',1,1,NULL,3,'{}')",
  );
  const work = createWorkRequests(
    createRecoveredViewerWorkStore({
      storage: hub.hub,
      verifyAccess: hub.viewers.verifyAccess,
      repositoryOf: () => "sample/widgets",
    }),
  );
  return (access: ViewerAccess, idempotencyKey: string) =>
    work.record(
      access,
      {
        kind: "work.retry",
        v: 1,
        id: idempotencyKey,
        payload: {
          workId: "work-7",
          expectedEvidenceRevision: 1,
          idempotencyKey,
        },
      },
      AbortSignal.timeout(5_000),
    );
}

async function accessOf(hub: TestHub, token: string) {
  const { signal } = new AbortController();
  const principal = await hub.viewers.auth.bearer(
    { instanceId: hub.pin.instanceId, token, path: "/feed/hello" },
    signal,
    0,
  );
  assert(principal?.session);
  return principal.session.access;
}

test("a request prepared in a browser session ends with that session", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const request = workRequests(hub);
  const principalId = "front:alice:40example.com";
  const prepare = async () => {
    const { token } = await hub.viewers.openSession(principalId);
    const { signal } = new AbortController();
    const { instanceId } = hub.pin;
    const principal = await hub.viewers.auth.session(
      { instanceId, token, path: "/auth/me" },
      signal,
      0,
    );
    assert(principal?.session);
    return principal.session.access;
  };
  const signedOut = await prepare();
  expect(await request(signedOut, "first")).toMatchObject({ ok: true });
  await hub.hub.endSessions(principalId, signedOut.sessionHash ?? "");
  expect(await request(signedOut, "second")).toMatchObject({
    ok: false,
    code: "unauthorized",
  });
  const lapsed = await prepare();
  scratch.advance(12 * HOUR);
  expect(await request(lapsed, "third")).toMatchObject({
    ok: false,
    code: "grant-stale",
  });
});

/** Alice's token requests as her listener admitted them. Each reaches its
 * decision only when a test sends it on. */
async function admitted(
  hub: TestHub,
  proof: "front" | "session" | "bearer",
  bearerToken = "",
) {
  const { signal } = new AbortController();
  const { instanceId } = hub.pin;
  const { auth, openSession } = hub.viewers;
  const admit = {
    front: () =>
      auth.front(
        { instanceId, secret: FRONT_SECRET, identity: "alice@example.com" },
        signal,
        0,
      ),
    session: async () =>
      auth.session(
        {
          instanceId,
          path: "/auth/me",
          ...(await openSession(principalOfAlice)),
        },
        signal,
        0,
      ),
    bearer: () =>
      auth.bearer(
        { instanceId, token: bearerToken, path: "/feed/tokens/revoke" },
        signal,
        0,
      ),
  };
  const principal = await admit[proof]();
  assert(principal?.session);
  const caller = { ...principal, kind: proof };
  return {
    access: { sessionHash: "", ...principal.session.access },
    async decide(message: ReturnType<typeof frame> & { path?: string }) {
      const handler = hub.handlers.auth?.[message.kind];
      assert(handler);
      const request: Partial<HubRequest> = {
        principal: caller,
        path: message.path ?? "",
        message,
        signal,
      };
      return await handler(request as HubRequest);
    },
  };
}

const refreshOf = (tokenId: string, key: string) =>
  frame("viewer.token.refresh", { idempotencyKey: key, tokenId });
const revokeOf = (tokenId: string) =>
  frame("viewer.token.revoke", { idempotencyKey: "revoke", tokenId });

test("a token request that a new grant overtook changes no token", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const { decide } = await admitted(hub, "front");
  const { tokenId } = await hub.admin.issueToken({
    viewer: ALICE,
    tokenClass: "human-cli",
    label: "laptop",
    lifetimeMs: HOUR,
  });
  await hub.admin.allowViewer(terms);
  const overtaken = new RequestRefusal("grant-changed");
  for (const message of [
    issue("late"),
    refreshOf(tokenId, "late"),
    revokeOf(tokenId),
    frame("viewer.token.list", { limit: 10 }),
  ])
    await expect(decide(message)).rejects.toEqual(overtaken);
  // Nor does a decision that was waiting while the grant changed.
  expect(
    await hub.hub.revokeToken(principalOfAlice, tokenId, scratch.clock.now(), {
      grantRevision: 1,
    }),
  ).toMatchObject({ ok: false, code: "grant-unavailable" });
  expect(hub.admin.viewers()).toMatchObject([
    { viewer: ALICE, tokens: [{ tokenId }] },
  ]);
  const { decide: current } = await admitted(hub, "front");
  expect(await current(revokeOf(tokenId))).toMatchObject({ status: 200 });
});

test("a quarantined Hub gives out no token or session, and still revokes and signs out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const before = await browser(hub);
  const { payload } = await tokens(hub, before, "issue", issue("before"));
  const { tokenId } = payload;
  const signedIn = await signIn(hub);
  await hub.restart(0, "restore");
  const alice = await browser(hub);
  const held = refused(503, "quarantine-active");
  expect(await tokens(hub, alice, "issue", issue("held"))).toEqual(held);
  const refresh = refreshOf(tokenId, "held");
  expect(await tokens(hub, alice, "refresh", refresh)).toEqual(held);
  expect(await tokens(hub, alice, "revoke", revokeOf(tokenId))).toMatchObject({
    status: 200,
  });
  await expect(hub.viewers.openSession(principalOfAlice)).rejects.toEqual(
    new RequestRefusal("quarantine-active"),
  );
  expect(
    await ask(hub, "auth", "/auth/logout-all", signedIn.write),
  ).toMatchObject({ status: 200 });
  expect(await ask(hub, "auth", "/auth/me", signedIn.cookie)).toEqual(
    refused(401, "unauthorized"),
  );
  scratch.advance(360_000);
  await hub.viewers.openSession(principalOfAlice);
  expect(await tokens(hub, alice, "issue", issue("after"))).toMatchObject({
    status: 200,
  });
});

test("a token refreshed all day takes one of the twenty places", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const ttlMs = 24 * HOUR;
  const { payload } = await tokens(hub, alice, "issue", issue("0", { ttlMs }));
  let { tokenId } = payload;
  for (let hour = 1; hour <= 22; hour += 1) {
    scratch.advance(HOUR);
    const next = refreshOf(tokenId, String(hour));
    const answer = await tokens(hub, alice, "refresh", next);
    expect(answer.status).toBe(200);
    ({ tokenId } = answer.payload);
  }
  scratch.advance(HOUR);
  expect(hub.admin.viewers()).toMatchObject([{ tokens: [{ tokenId }] }]);
  expect(await tokens(hub, alice, "issue", issue("other"))).toMatchObject({
    status: 200,
  });
});

test("a token that ran out before its refresh was recorded has no successor", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const { payload } = await tokens(hub, alice, "issue", issue("one"));
  const held = hub.hub.findToken(payload.tokenId);
  assert(held);
  const successor = { ...held, tokenId: "b".repeat(32), secretHash: "b" };
  const rotation = {
    successorId: successor.tokenId,
    grantRevision: 1,
    graceEndsAtMs: scratch.clock.now() + 60_000,
  };
  const prior = { ...held, rotation };
  scratch.advance(HOUR);
  expect(
    await hub.hub.admitToken(successor, "refresh:late", { prior }),
  ).toMatchObject({ ok: false, code: "grant-unavailable" });
});

test("a token that was just revoked cannot revoke its successor", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const { payload: first } = await tokens(hub, alice, "issue", issue("one"));
  const { payload: second } = await tokens(
    hub,
    alice,
    "refresh",
    refreshOf(first.tokenId, "two"),
  );
  const { decide } = await admitted(hub, "bearer", first.token);
  // The revocation is being recorded while the token's own request is checked.
  const [revoked, late] = await Promise.allSettled([
    hub.admin.revokeToken({ tokenId: first.tokenId }),
    decide(revokeOf(second.tokenId)),
  ]);
  expect(revoked).toMatchObject({ value: { alreadyRevoked: false } });
  expect(late).toMatchObject({ reason: new RequestRefusal("unauthorized") });
  expect(hub.admin.viewers()).toMatchObject([
    { tokens: [{ tokenId: second.tokenId }] },
  ]);
  const current = await admitted(hub, "bearer", second.token);
  expect(await current.decide(revokeOf(second.tokenId))).toMatchObject({
    status: 200,
  });
});

test("a session that was just signed out cannot sign out the others", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const { access, decide } = await admitted(hub, "session");
  const other = await admitted(hub, "session");
  const all = { ...frame("auth.session.manage", {}), path: "/auth/logout-all" };
  await hub.hub.endSessions(access.principalId, access.sessionHash);
  await expect(decide(all)).rejects.toEqual(new RequestRefusal("unauthorized"));
  expect(await other.decide(issue("open"))).toMatchObject({ status: 200 });
});

test("a token request that a sign-out overtook changes no token", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const alice = await browser(hub);
  const { payload: held } = await tokens(hub, alice, "issue", issue("held"));
  const { access, decide } = await admitted(hub, "session");
  expect(await decide(issue("open"))).toMatchObject({ status: 200 });
  await hub.hub.endSessions(access.principalId, access.sessionHash);
  const ended = new RequestRefusal("unauthorized");
  for (const message of [
    issue("late"),
    refreshOf(held.tokenId, "late"),
    revokeOf(held.tokenId),
  ])
    await expect(decide(message)).rejects.toEqual(ended);
  const [viewer] = hub.admin.viewers();
  expect(viewer?.tokens).toHaveLength(2);
  // The person is still signed in elsewhere, and the token was left alone.
  expect(
    await tokens(hub, alice, "refresh", refreshOf(held.tokenId, "elsewhere")),
  ).toMatchObject({ status: 200 });
});

test("a request prepared under a revoked grant stays refused after a new grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const request = workRequests(hub);
  const issued = () =>
    hub.admin.issueToken({
      viewer: ALICE,
      tokenClass: "human-cli",
      label: "laptop",
      lifetimeMs: HOUR,
    });
  const before = await issued();
  const { token: cookie } = await hub.viewers.openSession(
    "front:alice:40example.com",
  );
  const prepared = await accessOf(hub, before.token);
  const alice = await browser(hub);
  expect(
    await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" }),
  ).toMatchObject({ grantRevision: 2, status: "revoked" });
  const ended = async () => {
    expect(await hello(hub, bearer(before.token), "cli")).toEqual(
      refused(401, "token-revoked"),
    );
    expect(
      await ask(hub, "auth", "/auth/me", {
        Cookie: `__Host-jig_session=${cookie}`,
      }),
    ).toEqual(refused(401, "unauthorized"));
  };
  await ended();
  expect(await hello(hub, asAlice)).toEqual(refused(403, "outside-scope"));
  expect(await request(prepared, "late")).toMatchObject({ ok: false });
  expect(await hub.admin.allowViewer(terms)).toMatchObject({
    grantRevision: 3,
  });
  // The new grant is the same scope, and still revives nothing of the old one.
  await ended();
  expect(await request(prepared, "late")).toMatchObject({
    ok: false,
    code: "grant-changed",
  });
  expect(await tokens(hub, alice, "issue", issue("late"))).toEqual(
    refused(403, "csrf-failed"),
  );
  const fresh = await accessOf(hub, (await issued()).token);
  expect(await request(fresh, "fresh")).toMatchObject({ ok: true });
});

test("a viewer's revocation is reported only once the work partition applied it", async () => {
  using scratch = enrollmentScratch();
  const broken = { partition: "" };
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    append: async (entry) =>
      entry.partition === broken.partition
        ? { ok: false, code: "unavailable" }
        : await log.append(entry),
  });
  await using hub = await openHub(scratch, "hub", { wrapLog });
  await hub.admin.allowViewer(terms);
  const revoke = () =>
    hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
  broken.partition = "work";
  await expect(revoke()).rejects.toEqual(
    expect.objectContaining({
      failure: expect.objectContaining({ code: "recovery-paused" }),
    }),
  );
  expect(await hello(hub, asAlice)).toEqual(refused(503, "recovery-paused"));
  broken.partition = "";
  await hub.restart();
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  expect(await revoke()).toMatchObject({ alreadyRevoked: true });
  expect(await hello(hub, asAlice)).toEqual(refused(403, "outside-scope"));
});

test("a narrowed grant narrows what its tokens may do", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const request = workRequests(hub);
  const { token } = await hub.admin.issueToken({
    viewer: ALICE,
    tokenClass: "human-cli",
    label: "laptop",
    lifetimeMs: HOUR,
  });
  const prepared = await accessOf(hub, token);
  const wide = await hello(hub, bearer(token), "cli");
  await hub.admin.allowViewer({ ...terms, capabilities: ["work.read"] });
  const narrow = await hello(hub, bearer(token), "cli");
  expect(narrow.payload).toMatchObject({
    capabilities: ["work.read"],
    grantRevision: 2,
  });
  expect(narrow.payload.scopeDigest).not.toBe(wide.payload.scopeDigest);
  expect(await request(prepared, "late")).toMatchObject({
    ok: false,
    code: "grant-changed",
  });
});

test("a token decision that a revocation overtook is not stored", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  const request = workRequests(hub);
  const issueToken = () =>
    hub.admin.issueToken({
      viewer: ALICE,
      tokenClass: "human-cli",
      label: "laptop",
      lifetimeMs: HOUR,
    });
  const { token, tokenId } = await issueToken();
  const prepared = await accessOf(hub, token);
  const { signal } = new AbortController();
  /** Rotate the token, with something else decided just before it commits. */
  const rotate = (id: string, meanwhile: () => Promise<unknown>) =>
    hub.viewers.directory.write(
      "front:alice:40example.com",
      signal,
      async (transaction) => {
        const prior = transaction.token(id);
        assert(prior);
        await meanwhile();
        const rotation = {
          successorId: "next",
          grantRevision: prior.grantRevision,
          graceEndsAtMs: prior.expiresAtMs,
        };
        return await transaction.rotate(
          { ...prior, rotation },
          { ...prior, tokenId: "next", secretHash: "next" },
          "refresh",
          signal,
        );
      },
    );
  const changed = { ok: false, code: "grant-changed" };
  expect(
    await rotate(tokenId, () => hub.admin.revokeToken({ tokenId })),
  ).toMatchObject(changed);
  expect(await request(prepared, "late")).toMatchObject({
    ok: false,
    code: "token-revoked",
  });
  const other = await issueToken();
  expect(
    await rotate(other.tokenId, () => hub.admin.allowViewer(terms)),
  ).toMatchObject(changed);
  expect(hub.hub.findToken("next")).toBeUndefined();
});

test("two Hubs with the same viewers never accept each other's credentials", async () => {
  using scratch = enrollmentScratch();
  // Even a key file copied from one Hub to the other joins nothing.
  const { privateKey: signingKey } = generateKeyPairSync("ed25519");
  const same = { seed: "same", signingKey };
  await using one = await openHub(scratch, "one", same);
  await using two = await openHub(scratch, "two", same);
  const list = (pageCursor?: string) =>
    frame("viewer.token.list", { limit: 1, ...(pageCursor && { pageCursor }) });
  const open = async (hub: TestHub) => {
    await hub.admin.allowViewer(terms);
    const alice = await browser(hub);
    const { payload } = await tokens(hub, alice, "issue", issue("one"));
    await tokens(hub, alice, "issue", issue("two"));
    const page = await tokens(hub, alice, "list", list());
    return {
      alice,
      token: payload.token,
      cursor: page.payload.page.nextCursor,
    };
  };
  const inOne = await open(one);
  const inTwo = await open(two);
  // Only now: the same draws must not give both Hubs the same session.
  const session = await one.viewers.openSession("front:alice:40example.com");
  const untouched = ["directory", "work"].map((p) => two.hub.partitionHead(p));
  const disclosed = "alice";
  for (const [answer, status, code] of [
    [await hello(two, bearer(inOne.token), "cli"), 401, "unauthorized"],
    [
      await ask(two, "auth", "/auth/me", {
        Cookie: `__Host-jig_session=${session.token}`,
      }),
      401,
      "unauthorized",
    ],
    [
      await tokens(two, inOne.alice, "issue", issue("three")),
      403,
      "csrf-failed",
    ],
    [
      await tokens(two, inTwo.alice, "list", list(inOne.cursor)),
      400,
      "cursor-invalid",
    ],
    [
      await hello(two, { ...asAlice, "x-jig-instance-id": "one" }),
      403,
      "instance-mismatch",
    ],
  ] as const) {
    expect(answer).toEqual(refused(status, code));
    expect(JSON.stringify(answer)).not.toContain(disclosed);
  }
  expect(["directory", "work"].map((p) => two.hub.partitionHead(p))).toEqual(
    untouched,
  );
  expect(
    await tokens(two, inTwo.alice, "list", list(inTwo.cursor)),
  ).toMatchObject({ status: 200 });
});
