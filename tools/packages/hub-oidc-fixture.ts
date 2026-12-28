// Scope: people of a company's identity provider for the whole-Hub tests: what
// a checked ID token says of them, and their browser after signing in.
import { strict as assert } from "node:assert";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import { oidcPrincipal } from "../../packages/hub/src/identity/viewer-names.ts";
import { ORIGIN, type TestHub } from "./hub-enrollment-fixture.ts";
import { ask, frame } from "./hub-viewer-requests.ts";
import {
  HIDDEN,
  ISSUE,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

export const ISSUER = "https://company.example.test";
export const READERS: GroupGrant = {
  group: "readers",
  repositories: [WIDGETS.repoId],
  capabilities: ["work.read"],
  fleetScope: "none",
};
export const OPERATORS: GroupGrant = {
  group: "operators",
  repositories: [SECRETS.repoId],
  capabilities: ["work.operate", "health.read"],
  fleetScope: "all",
};

/** The settings of a Hub, which a test may change between two starts. */
export function oidcSettings(...groupGrants: GroupGrant[]) {
  const settings = { issuer: ISSUER, groupClaim: "groups", groupGrants };
  return { settings, oidc: () => settings };
}

/** The claims of a checked ID token. */
export const person = (sub: string, groups?: unknown, more: object = {}) => ({
  sub,
  email: `${sub}@company.example.test`,
  name: `Person ${sub}`,
  ...(groups === undefined ? {} : { groups }),
  ...more,
});

export function nameOf(sub: string): string {
  const name = oidcPrincipal(ISSUER, sub);
  assert(name);
  return name;
}

/** The person's browser after a sign-in that opened a session. */
export async function signedIn(
  hub: TestHub,
  sub: string,
  groups?: readonly string[],
) {
  const signIn = await hub.signIn(person(sub, groups));
  assert(signIn.ok, "the sign-in opened no session");
  const cookie = { Cookie: `__Host-jig_session=${signIn.token}` };
  const me = await ask(hub, "auth", "/auth/me", cookie);
  const write = {
    ...cookie,
    Origin: ORIGIN,
    "X-Jig-Csrf": me.payload.csrfToken,
  };
  return {
    cookie,
    write,
    expiresAtMs: signIn.expiresAtMs,
    /** Signs out, as the browser does: with no message. */
    leave: () => ask(hub, "auth", "/auth/logout", write),
    me: () => ask(hub, "auth", "/auth/me", cookie),
    read: (path: string, kind: string, payload: object = {}, extra = {}) =>
      ask(hub, "auth", path, { ...write, ...extra }, frame(kind, payload)),
  };
}

export type SignedIn = Awaited<ReturnType<typeof signedIn>>;

/** Work orders for both issues, so that a request on either can be recorded. */
export function storeOrders(hub: TestHub): void {
  storeWork(hub, (db) => {
    for (const workId of [ISSUE, HIDDEN])
      db.run(`INSERT INTO work_order VALUES ('work',?,?,1,1,NULL,1,'{}')`, [
        workId,
        workId,
      ]);
  });
}

/** The page a sign-in without a session answers with. */
export async function refusedPage(
  hub: TestHub,
  claims: ReturnType<typeof person>,
): Promise<string> {
  const signIn = await hub.signIn(claims);
  assert(!signIn.ok, "the sign-in opened a session");
  assert.equal(signIn.page.status, 403);
  return signIn.page.body;
}
