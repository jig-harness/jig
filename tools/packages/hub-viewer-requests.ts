// Scope: what the viewer tests send a whole Hub over its real listeners: Alice
// behind the trusted front, in a signed-in browser, or with a scoped token.
import { createHash } from "node:crypto";
import { expect } from "bun:test";
import {
  FRONT_SECRET,
  ORIGIN,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const ALICE = "front:alice@example.com";
export const asAlice = {
  "x-jig-front-secret": FRONT_SECRET,
  "x-jig-viewer": "Alice@Example.com",
};
export const terms = {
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
  /** When a refused request may be sent again. */
  readonly retryMs?: number;
}

export async function ask(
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
  const reply = (await response.json()) as Payload & {
    payload?: Payload;
    meta?: { retryMs?: number };
  };
  const retryMs = reply.meta?.retryMs;
  return {
    status: response.status,
    cookie: response.headers.get("set-cookie"),
    payload: reply.payload ?? reply,
    ...(retryMs === undefined ? {} : { retryMs }),
  };
}

export const frame = (kind: string, payload: object) => ({
  kind,
  v: 1,
  id: "request",
  payload,
});

export const hello = (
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

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export const issue = (key: string, changed: object = {}) =>
  frame("viewer.token.issue", {
    idempotencyKey: key,
    label: "laptop",
    tokenClass: "human-cli",
    capabilities: ["work.read"],
    ttlMs: HOUR,
    ...changed,
  });

export const tokens = (
  hub: TestHub,
  headers: Record<string, string>,
  operation: "issue" | "refresh" | "list" | "revoke",
  message: object,
) => ask(hub, "feed", `/feed/tokens/${operation}`, headers, message);

/** Alice in her browser, with what a write needs besides the front's proof. */
export async function browser(
  hub: TestHub,
  proof: Record<string, string> = asAlice,
) {
  const { payload } = await hello(hub, proof);
  return { ...proof, Origin: ORIGIN, "X-Jig-Csrf": payload.csrfToken };
}

export const principalOfAlice = "front:alice:40example.com";

/** Alice's browser after signing in, with what its page read from `/auth/me`. */
export async function signIn(hub: TestHub) {
  const { token } = await hub.viewers.openSession(principalOfAlice);
  const cookie = { Cookie: `__Host-jig_session=${token}` };
  const { payload } = await ask(hub, "auth", "/auth/me", cookie);
  return {
    cookie,
    write: { ...cookie, Origin: ORIGIN, "X-Jig-Csrf": payload.csrfToken },
  };
}

export const refused = (status: number, code: string) =>
  expect.objectContaining({
    status,
    payload: expect.objectContaining({ code }),
  });

export const refreshOf = (tokenId: string, key: string) =>
  frame("viewer.token.refresh", { idempotencyKey: key, tokenId });
export const revokeOf = (tokenId: string) =>
  frame("viewer.token.revoke", { idempotencyKey: "revoke", tokenId });

/** The name a viewer reads a hold or stop by: a digest of its request ID. */
export const holdNamed = (requestId: string): string =>
  `hold:${createHash("sha256").update(requestId).digest("hex").slice(0, 32)}`;
