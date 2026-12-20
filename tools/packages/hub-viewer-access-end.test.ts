// Scope: how a viewer's access ends: a person signs out whatever became of the
// grant, a token loses its last capability, and a revocation takes every token
// that the revoked one replaced.
import { expect, spyOn, test } from "bun:test";
import {
  ORIGIN,
  enrollmentScratch,
  openHub,
} from "./hub-enrollment-fixture.ts";
import {
  HOUR,
  ask,
  bearer,
  browser,
  frame,
  hello,
  issue,
  refreshOf,
  refused,
  revokeOf,
  signIn,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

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
