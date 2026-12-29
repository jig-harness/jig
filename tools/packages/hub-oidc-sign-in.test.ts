// Scope: signing in with the company's provider over a whole Hub's listeners:
// what opens a session, and every answer that must not.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MAX_FLOWS,
  MAX_FLOWS_PER_COOKIE,
} from "../../packages/hub/src/identity/sign-in-flows.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  ORIGIN,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { READERS } from "./hub-oidc-fixture.ts";
import {
  ACCESS_TOKEN,
  CALLBACK,
  CLIENT_SECRET,
  ISSUER,
  newBrowser,
  type Seen,
  type SignInProvider,
  signInProvider,
} from "./hub-oidc-sign-in-fixture.ts";
import { until } from "./hub-sources-fixture.ts";
import { ask, bearer, hello, HOUR, issue } from "./hub-viewer-requests.ts";
import { openWork } from "./hub-work-fixture.ts";

const open = (scratch: Scratch, provider: SignInProvider) =>
  openWork(scratch, { oidc: provider.oidc });

const PAGE = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
};

/** An answer that signed nobody in: a page of the Hub, and no session. */
function expectPage(answer: Seen, status: number, words: string) {
  expect(answer).toMatchObject({ status, location: null });
  expect(answer.body).toContain(words);
  expect(answer.setCookies.join()).not.toContain("jig_session");
  expect(Object.fromEntries(answer.headers)).toMatchObject(PAGE);
}
const ENDED = "used already";

test("a browser with no cookies signs in and is somebody at /auth/me", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  expect((await browser.get("/auth/me")).status).toBe(401);
  const address = new URL(await browser.login("/?view=all#/work"));
  expect(`${address.origin}${address.pathname}`).toBe(
    `${ISSUER}/oauth2/v1/authorize`,
  );
  const asked = Object.fromEntries(address.searchParams);
  expect(asked).toMatchObject({
    response_type: "code",
    response_mode: "query",
    code_challenge_method: "S256",
    redirect_uri: CALLBACK,
    scope: "openid profile email groups",
  });
  const back = await browser.get(provider.agree(address.href));
  expect(back).toMatchObject({
    status: 303,
    location: `${ORIGIN}/?view=all#/work`,
  });
  expect(Object.fromEntries(back.headers)).toMatchObject(PAGE);
  expect([...browser.jar.keys()]).toEqual(["__Host-jig_session"]);
  expect(back.setCookies.join()).toContain(`Max-Age=${(12 * HOUR) / 1000};`);
  const me = await browser.get("/auth/me");
  expect(me.status).toBe(200);
  expect(JSON.parse(me.body)).toMatchObject({
    principalId: provider.name(),
    capabilities: ["work.read"],
  });
  expect(provider.failures).toEqual([]);
});

test("a person with only a grant of their own signs in too", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider([]);
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  expectPage(
    await browser.signIn(provider),
    403,
    "nobody has given you access",
  );
  expect(browser.session()).toBeUndefined();
  await hub.admin.allowViewer({
    viewer: provider.name(),
    capabilities: ["work.read"],
    repositories: READERS.repositories as string[],
    fleetScope: "none",
    lifetimeMs: HOUR,
    actor: "operator",
  });
  expect((await browser.signIn(provider)).status).toBe(303);
  expect((await browser.get("/auth/me")).status).toBe(200);
});

test("a callback opens one session: replayed, it finds nothing", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const address = await browser.login();
  // The same browser still holds the flow's cookie, for another tab.
  await browser.login();
  const callback = provider.agree(address);
  expect((await browser.get(callback)).status).toBe(303);
  const asked = provider.state.sent.length;
  expectPage(await browser.get(callback), 403, ENDED);
  expect(provider.state.sent).toHaveLength(asked);
});

test("two callbacks at once open one session", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const callback = provider.agree(await browser.login());
  const both = await Promise.all([
    browser.get(callback),
    browser.get(callback),
  ]);
  expect(both.map(({ status }) => status).sort()).toEqual([303, 403]);
});

test("a code used a second time is refused, in a sign-in of its own", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const first = newBrowser(hub);
  const callback = provider.agree(await first.login());
  const code = new URL(callback, ORIGIN).searchParams.get("code") ?? "";
  expect((await first.get(callback)).status).toBe(303);
  const second = newBrowser(hub);
  const stolen = provider.agree(await second.login(), { code });
  expectPage(await second.get(stolen), 403, ENDED);
  // A code nobody used yet belongs to the sign-in it was given for.
  const victim = newBrowser(hub);
  const fresh = provider.agree(await victim.login());
  const taken = new URL(fresh, ORIGIN).searchParams.get("code") ?? "";
  const thief = newBrowser(hub);
  expectPage(
    await thief.get(provider.agree(await thief.login(), { code: taken })),
    403,
    ENDED,
  );
  expect(thief.session()).toBeUndefined();
  // A refused code is the person's own matter, and no news for the operator.
  expect(provider.failures).toEqual([]);
});

test("a callback without the flow cookie, or with another browser's, is refused", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const attacker = newBrowser(hub);
  const callback = provider.agree(await attacker.login());
  const victim = newBrowser(hub);
  expectPage(await victim.get(callback), 403, ENDED);
  await victim.login();
  expectPage(await victim.get(callback), 403, ENDED);
  expect(victim.session()).toBeUndefined();
  expect(provider.paths()).not.toContain("/oauth2/v1/token");
  // Refusing somebody else's browser did not end the sign-in of this one.
  expect((await attacker.get(callback)).status).toBe(303);
});

test("a callback whose state is wrong, missing or sent twice is refused", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const address = await browser.login();
  const good = provider.agree(address);
  const state = new URL(address).searchParams.get("state") ?? "";
  for (const wrong of [
    provider.agree(address, { state: `${state}x` }),
    provider.agree(address, { state: "" }),
    "/auth/callback",
    "/auth/callback?code=one",
    `${good}&state=${state}`,
  ]) {
    const held = browser.jar.get("__Host-jig_flow");
    expectPage(await browser.get(wrong), 403, ENDED);
    expect(browser.jar.get("__Host-jig_flow")).toBe(held);
  }
  expect(provider.paths()).not.toContain("/oauth2/v1/token");
  expect((await browser.get(good)).status).toBe(303);
});

test("a sign-in ends after ten minutes, and with the Hub's process", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const late = provider.agree(await browser.login());
  scratch.advance(HOUR / 6 - 1);
  const inTime = provider.agree(await browser.login());
  scratch.advance(1);
  expectPage(await browser.get(late), 403, ENDED);
  expect((await browser.get(inTime)).status).toBe(303);
  const before = provider.agree(await browser.login());
  await hub.restart();
  expectPage(await browser.get(before), 403, ENDED);
});

test.each([
  ["//evil.example", "/"],
  ["/\\evil.example", "/"],
  ["https://evil.example", "/"],
  ["/.//evil.example", "/"],
  ["/x/..//evil.example", "/"],
  ["/\t/evil.example", "/"],
  ["/a\r\nSet-Cookie: x=y", "/"],
  ["/a\u202eb", "/"],
  ["javascript:alert(1)", "/"],
  ["work", "/"],
  ["", "/"],
  ["/auth/login", "/"],
  ["/auth/logout?x", "/"],
  [`/${"a".repeat(2_048)}`, "/"],
  ["/?focus=1#/work/issue:1", "/?focus=1#/work/issue:1"],
  ["/authors", "/authors"],
])("a return to %j goes to %j", async (asked, reached) => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const back = await newBrowser(hub).signIn(provider, asked);
  expect(back).toMatchObject({ status: 303, location: `${ORIGIN}${reached}` });
  // The page to return to is this Hub's own matter.
  expect(new URL(back.location ?? "").origin).toBe(ORIGIN);
});

test("a front's identity headers sign nobody in on the auth listener", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const front = {
    "X-Jig-Front-Secret": FRONT_SECRET,
    "X-Jig-Viewer": "owner@example.com",
  };
  await hub.admin.allowViewer({
    viewer: "front:owner@example.com",
    capabilities: ["work.read"],
    repositories: READERS.repositories as string[],
    fleetScope: "none",
    lifetimeMs: HOUR,
    actor: "operator",
  });
  const browser = newBrowser(hub);
  expect((await browser.get("/auth/me", front)).status).toBe(401);
  expectPage(
    await browser.get("/auth/callback?code=a&state=b", front),
    403,
    ENDED,
  );
  const { location } = await browser.get("/auth/login", front);
  const back = await browser.get(provider.agree(location ?? ""), front);
  expect(back.status).toBe(303);
  // The person is the one the provider named, and never the front's.
  const me = await browser.get("/auth/me", front);
  expect(JSON.parse(me.body).principalId).toBe(provider.name());
});

test("signing in ends the session the browser came with and gives another token", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  await browser.signIn(provider);
  const planted = browser.session() ?? "";
  provider.person.sub = "grace";
  await browser.signIn(provider);
  expect(browser.session()).not.toBe(planted);
  const old = await ask(hub, "auth", "/auth/me", {
    Cookie: `__Host-jig_session=${planted}`,
  });
  expect(old.status).toBe(401);
  const me = await browser.get("/auth/me");
  expect(JSON.parse(me.body).principalId).toBe(provider.name());
  // A token somebody made up is never taken over as the session's.
  const fixed = newBrowser(hub);
  fixed.jar.set("__Host-jig_session", "a".repeat(43));
  fixed.jar.set("__Host-jig_flow", "b".repeat(43));
  await fixed.login();
  expect(fixed.jar.get("__Host-jig_flow")).not.toBe("b".repeat(43));
  await fixed.signIn(provider);
  expect(fixed.session()).not.toBe("a".repeat(43));
  // Somebody without access keeps the session they came with.
  provider.person.groups = [];
  expectPage(await fixed.signIn(provider), 403, "None of your groups");
  expect((await fixed.get("/auth/me")).status).toBe(200);
});

test("when the old session cannot be ended, no new one stays open", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  await browser.signIn(provider);
  const held = browser.session();
  const { endSessions } = hub.hub;
  let refusals = 1;
  Object.assign(hub.hub, {
    endSessions: async (...input: Parameters<typeof endSessions>) =>
      refusals-- > 0
        ? { ok: false, code: "busy" }
        : await endSessions(...input),
  });
  expectPage(await browser.signIn(provider), 503, "Nobody can sign in");
  expect(browser.session()).toBe(held);
  expect(openSessions(hub.config.databasePath)).toBe(1);
  // The provider did its part here too, and no quarantine is the reason.
  expect(provider.failures).toEqual(["hub-paused"]);
});

/** A callback whose browser hangs up once `reached`, when the Hub has seen it. */
async function leaveDuring(
  hub: TestHub,
  cookies: ReadonlyMap<string, string>,
  path: string,
  reached: Promise<void>,
) {
  const leaving = new AbortController();
  const gone = fetch(`${hub.listeners.auth?.origin}${path}`, {
    signal: leaving.signal,
    redirect: "manual",
    headers: {
      Cookie: [...cookies]
        .map(([name, value]) => `${name}=${value}`)
        .join("; "),
    },
  }).catch((error: Error) => error.name);
  await reached;
  leaving.abort();
  expect(await gone).toBe("AbortError");
  // Requests the Hub answers after the browser left, so it has seen that.
  for (let request = 0; request < 3; request += 1)
    await newBrowser(hub).get("/auth/me");
}

test("a browser that leaves before the answer ends the code's exchange, and nobody is told the provider fails", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const { state, usual } = provider;
  // More than the breaker would forgive a provider that really fails.
  for (let time = 0; time < 5; time += 1) {
    const path = provider.agree(await browser.login());
    const asked = Promise.withResolvers<void>();
    const ended = Promise.withResolvers<void>();
    state.override = async () => {
      const request = state.sent.at(-1);
      if (!request?.form) return await usual();
      request.signal.addEventListener("abort", () => ended.resolve());
      asked.resolve();
      await ended.promise;
      throw new DOMException("Aborted", "AbortError");
    };
    await leaveDuring(hub, browser.jar, path, asked.promise);
    await ended.promise;
  }
  state.override = usual;
  expect((await browser.signIn(provider)).status).toBe(303);
  expect(openSessions(hub.config.databasePath)).toBe(1);
  expect(provider.failures).toEqual([]);
});

test("a browser that leaves while its session is recorded keeps the one it had, and no other stays open", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  await browser.signIn(provider);
  const { admitSession } = hub.hub;
  const recorded = Promise.withResolvers<void>();
  const left = Promise.withResolvers<void>();
  Object.assign(hub.hub, {
    admitSession: async (...input: Parameters<typeof admitSession>) => {
      const stored = await admitSession(...input);
      recorded.resolve();
      await left.promise;
      return stored;
    },
  });
  const path = provider.agree(await browser.login());
  await leaveDuring(hub, browser.jar, path, recorded.promise);
  expect(openSessions(hub.config.databasePath)).toBe(2);
  left.resolve();
  await until(
    "the late session's end",
    () => openSessions(hub.config.databasePath) === 1,
  );
  expect((await browser.get("/auth/me")).status).toBe(200);
});

test("a session whose access could not be handed on does not stay open", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  Object.assign(hub.hub, {
    propagateGrant: async () => ({ ok: false, code: "busy" }),
  });
  expectPage(await newBrowser(hub).signIn(provider), 503, "Nobody can sign in");
  expect(openSessions(hub.config.databasePath)).toBe(0);
});

test("a browser that leaves the login gives its place back", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const { state, usual } = provider;
  const asked = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  state.override = async () => {
    asked.resolve();
    await answer.promise;
    return await usual();
  };
  const cookies = new Map<string, string>();
  await leaveDuring(hub, cookies, "/auth/login", asked.promise);
  answer.resolve();
  state.override = usual;
  await fillFlows(hub, MAX_FLOWS);
  expect((await newBrowser(hub).get("/auth/login")).status).toBe(503);
}, 60_000);

test("a login that the provider's answer ends gives its place back", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  await fillFlows(hub, MAX_FLOWS - 1);
  // What the Hub read of the provider is too old to use by now.
  await provider.clock.advance(HOUR);
  provider.state.override = async () => provider.answer(404, {});
  const refused = await newBrowser(hub).get("/auth/login");
  expectPage(refused, 403, "could not check");
  provider.state.override = provider.usual;
  await provider.clock.advance(30_000);
  await newBrowser(hub).login();
  expect((await newBrowser(hub).get("/auth/login")).status).toBe(503);
}, 60_000);

test("sign-ins that wait for a slow provider take no place of a signed-in person", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const inside = newBrowser(hub);
  await inside.signIn(provider);
  await provider.clock.advance(HOUR);
  const answer = Promise.withResolvers<void>();
  provider.state.override = async () => {
    await answer.promise;
    return await provider.usual();
  };
  const places = 32;
  const waiting = Array.from({ length: places + 1 }, () =>
    newBrowser(hub).get("/auth/login"),
  );
  // One finds every place taken, while the others wait for the provider.
  const turnedAway = await Promise.race(waiting);
  expect(JSON.parse(turnedAway.body)).toMatchObject({
    payload: { code: "hub-busy" },
  });
  expect((await inside.get("/auth/me")).status).toBe(200);
  answer.resolve();
  const answers = await Promise.all(waiting);
  expect(answers.filter(({ status }) => status === 303)).toHaveLength(places);
});

test("a callback with an error shows the Hub's page and none of the provider's words", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const address = await browser.login();
  const words = "<b>call 555-0100 to unlock</b>";
  const denied = provider.agree(address, {
    error: "access_denied",
    error_description: words,
  });
  const page = await browser.get(denied);
  expectPage(page, 403, "did not let you in");
  expect(page.body).not.toContain("555-0100");
  expect(page.body).not.toContain("access_denied");
  // The flow ended with it, though a code came too.
  expectPage(await browser.get(provider.agree(address)), 403, ENDED);
  // The operator learns which refusal it was, and nothing else of the answer.
  expect(provider.failures).toEqual(["provider-said-access-denied"]);
  expect(provider.paths()).not.toContain("/oauth2/v1/token");
});

test("the operator learns what the provider refused, from a list and never in its words", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const refusedAs = async (answer: Record<string, string>) => {
    const sent = provider.agree(await browser.login(), answer);
    expectPage(await browser.get(sent), 403, "did not let you in");
    return provider.failures.splice(0);
  };
  expect(await refusedAs({ error: "invalid_scope" })).toEqual([
    "provider-said-invalid-scope",
  ]);
  expect(await refusedAs({ error: "toString" })).toEqual([
    "provider-said-something-else",
  ]);
  // Sent twice, it is not to be believed.
  const twice = provider.agree(await browser.login(), {
    error: "invalid_scope",
  });
  await browser.get(`${twice}&error=access_denied`);
  expect(provider.failures.splice(0)).toEqual(["provider-said-something-else"]);
  // No error and no code either: there is nothing to name.
  expect(await refusedAs({ code: "" })).toEqual([
    "provider-said-something-else",
  ]);
});

test("whoever the provider or the Hub refuses can sign in as somebody else", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const promptAt = (address: string) =>
    new URL(address).searchParams.get("prompt");
  const usual = await browser.login();
  // Usually the provider may let in who is signed in there already.
  expect(promptAt(usual)).toBeNull();
  const pages = [
    await browser.get(provider.agree(usual, { error: "access_denied" })),
  ];
  provider.person.groups = ["nobody's"];
  pages.push(await browser.signIn(provider));
  for (const page of pages) {
    expect(page.status).toBe(403);
    const [, link = ""] =
      /<a href="([^"]*)">[^<]*somebody else/.exec(page.body) ?? [];
    const { status, location } = await browser.get(link);
    expect(status).toBe(303);
    expect(promptAt(location ?? "")).toBe("login");
  }
  // A sign-in that merely ended says nothing against the person.
  const ended = await browser.get("/auth/callback");
  expect(ended.body).not.toContain("somebody else");
});

test("an answer in another issuer's name is refused before its code is used", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  const mixed = provider.agree(await browser.login(), {
    iss: "https://other.example",
  });
  expectPage(await browser.get(mixed), 403, "could not check");
  expect(provider.paths()).not.toContain("/oauth2/v1/token");
  expect(provider.failures).toEqual(["response-issuer-mismatch"]);
});

test("an ID token made for another sign-in is refused", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browser = newBrowser(hub);
  provider.claims.nonce = "ignored";
  const address = new URL(await browser.login());
  address.searchParams.set("nonce", "of-another-sign-in");
  expectPage(
    await browser.get(provider.agree(address.href)),
    403,
    "could not check",
  );
  expect(provider.failures).toEqual(["nonce-mismatch"]);
});

test("open sign-ins are capped, before the provider is asked for anything", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  // One browser's sign-ins take no more than its own places.
  const tabs = newBrowser(hub);
  const addresses: string[] = [];
  for (let tab = 0; tab <= MAX_FLOWS_PER_COOKIE; tab += 1)
    addresses.push(await tabs.login());
  expectPage(await tabs.get(provider.agree(addresses[0] ?? "")), 403, ENDED);
  await fillFlows(hub, MAX_FLOWS - MAX_FLOWS_PER_COOKIE);
  // What the Hub read of the provider is too old to use by now.
  await provider.clock.advance(HOUR);
  const asked = provider.state.sent.length;
  const late = newBrowser(hub);
  expectPage(await late.get("/auth/login"), 503, "Nobody can sign in");
  expect(late.jar.size).toBe(0);
  expect(provider.state.sent).toHaveLength(asked);
  expect(provider.failures).toEqual(["too-many-sign-ins"]);
  // A place comes back when a sign-in ends, and all of them in ten minutes.
  expect((await tabs.get(provider.agree(addresses[1] ?? ""))).status).toBe(303);
  await late.login();
  scratch.advance(HOUR / 6);
  await newBrowser(hub).login();
}, 60_000);

test("a provider that fails refuses new sign-ins only, and the operator learns why", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const inside = newBrowser(hub);
  await inside.signIn(provider);
  const waiting = newBrowser(hub);
  const answerOf = async (answer: () => ReturnType<typeof provider.usual>) => {
    const callback = provider.agree(await waiting.login());
    provider.state.override = answer;
    const page = await waiting.get(callback);
    provider.state.override = provider.usual;
    return page;
  };
  const { answer, failures } = provider;
  expectPage(
    await answerOf(async () => answer(401, { error: "invalid_client" })),
    403,
    "could not check",
  );
  expectPage(
    await answerOf(async () => answer(302, { error: "invalid_client" })),
    403,
    "could not check",
  );
  expect(failures).toEqual(["client-refused", "redirect-refused"]);
  expectPage(
    await answerOf(async () => answer(503, {})),
    503,
    "Nobody can sign in",
  );
  await provider.clock.advance(HOUR / 6);
  provider.state.override = async () => answer(503, {});
  expectPage(
    await newBrowser(hub).get("/auth/login"),
    503,
    "Nobody can sign in",
  );
  expect((await inside.get("/auth/me")).status).toBe(200);
});

test("a provider without S256 gets no sign-in", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  provider.state.discovery.code_challenge_methods_supported = ["plain"];
  await using hub = await open(scratch, provider);
  const page = await newBrowser(hub).get("/auth/login");
  expectPage(page, 403, "could not check");
  expect(provider.failures).toEqual(["pkce-unsupported"]);
});

test("a Hub in recovery quarantine opens no session", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  await hub.restart(0, "restore");
  const browser = newBrowser(hub);
  expectPage(await browser.signIn(provider), 503, "Nobody can sign in");
  expect(browser.session()).toBeUndefined();
  // The provider did its part, so the operator must not look there.
  expect(provider.failures).toEqual(["hub-quarantined"]);
});

test("a Hub without a provider has no sign-in, and both routes only read", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  {
    await using hub = await openWork(scratch, {});
    for (const path of ["/auth/login", "/auth/callback?code=a&state=b"])
      expect((await newBrowser(hub).get(path)).status).toBe(404);
  }
  using other = enrollmentScratch();
  await using hub = await open(other, provider);
  const post = await ask(hub, "auth", "/auth/login", { Origin: ORIGIN });
  expect(post.status).toBe(405);
  const twice = await newBrowser(hub).get("/auth/login", {
    Cookie: "__Host-jig_flow=a; __Host-jig_flow=b",
  });
  expect(twice.status).toBe(400);
  expect(twice.headers.get("referrer-policy")).toBe("no-referrer");
});

test("logout-all ends the tokens made from the person's sessions, also refreshed ones", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await open(scratch, provider);
  const browsers = [newBrowser(hub), newBrowser(hub)];
  const made = [];
  for (const browser of browsers) {
    await browser.signIn(provider);
    const cookie = { Cookie: `__Host-jig_session=${browser.session()}` };
    const { payload } = await ask(hub, "auth", "/auth/me", cookie);
    const write = {
      ...cookie,
      Origin: ORIGIN,
      "X-Jig-Csrf": payload.csrfToken,
    };
    const token = await ask(
      hub,
      "auth",
      "/feed/tokens/issue",
      write,
      issue(`from-${made.length}`),
    );
    made.push({ write, token: token.payload });
  }
  const [one, two] = made;
  if (!one || !two) throw new Error("two browsers signed in");
  const refreshed = await ask(hub, "auth", "/feed/tokens/refresh", two.write, {
    kind: "viewer.token.refresh",
    v: 1,
    id: "request",
    payload: { tokenId: one.token.tokenId, idempotencyKey: "again" },
  });
  const all = [one.token, two.token, refreshed.payload];
  // Each record names its session, and the refreshed one that of the first.
  const [first, second, third] = all.map(
    ({ tokenId }) => hub.hub.findToken(tokenId)?.sessionHash,
  );
  expect(first).toHaveLength(64);
  expect(third).toBe(first ?? "");
  expect(second).not.toBe(first ?? "");
  for (const { token } of all)
    expect((await hello(hub, bearer(token), "cli")).status).toBe(200);
  await ask(hub, "auth", "/auth/logout-all", two.write);
  for (const { token } of all)
    expect((await hello(hub, bearer(token), "cli")).status).toBe(401);
});

test("no secret of a sign-in is written or shown", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  const written: string[] = [];
  const { log, error } = console;
  const record = (...input: unknown[]) => void written.push(Bun.inspect(input));
  Object.assign(console, { log: record, error: record });
  const browser = await (async () => {
    try {
      await using hub = await open(scratch, provider);
      const signedIn = newBrowser(hub);
      await signedIn.signIn(provider);
      await signedIn.get("/auth/me");
      const failing = newBrowser(hub);
      const callback = provider.agree(await failing.login());
      provider.state.override = async () =>
        provider.answer(401, {
          error: "invalid_client",
          error_description: CLIENT_SECRET,
        });
      await failing.get(callback);
      return Object.assign(signedIn, { failing });
    } finally {
      Object.assign(console, { log, error });
    }
  })();
  const session = browser.session() ?? "";
  expect(session).toHaveLength(43);
  const stored = readdirSync(scratch.directory).map((file) =>
    readFileSync(join(scratch.directory, file), "latin1"),
  );
  expect(stored.length).toBeGreaterThan(1);
  const shown = [...browser.seen, ...browser.failing.seen].map(
    ({ body, headers, setCookies }) =>
      [body, headers.get("location") ?? "", ...setCookies.slice(1)].join("\n"),
  );
  const [verifier = "", idToken = ""] = provider.secrets.slice(1);
  for (const secret of [
    CLIENT_SECRET,
    ACCESS_TOKEN,
    session,
    verifier,
    idToken,
  ]) {
    expect(secret.length).toBeGreaterThan(10);
    for (const text of [...stored, ...shown, ...written])
      expect(text.includes(secret)).toBe(false);
  }
});

/** Begin this many sign-ins, each in a browser of its own. */
async function fillFlows(hub: TestHub, flows: number) {
  for (let left = flows; left > 0; left -= 25)
    await Promise.all(
      Array.from({ length: Math.min(left, 25) }, () => newBrowser(hub).login()),
    );
}

function openSessions(databasePath: string): number {
  using db = new Database(databasePath, { readonly: true });
  return db
    .query(
      "SELECT 1 FROM credential WHERE kind='viewer-session' AND revoked_ms IS NULL",
    )
    .all().length;
}
