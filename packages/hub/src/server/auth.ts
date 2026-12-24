import { timingSafeEqual } from "node:crypto";
import { RequestRefusal } from "./refusal.ts";
import {
  type HostSignatureProof,
  hostContentDigestMatches,
  hostSignatureIsCurrent,
  verifyHostSignature,
} from "./signatures.ts";
import { isId, isNonNegativeInteger } from "./startup.ts";
import type {
  HostCredential,
  HubAuth,
  HubAuthMode,
  HubListener,
  HubPrincipal,
  HubRequestDeadline,
  ViewerPrincipal,
} from "./types.ts";
import type { RequestTarget } from "./wire.ts";

export interface AuthContext {
  readonly instanceId: string;
  readonly recoveryEpoch: number;
  readonly authMode: HubAuthMode;
  readonly dashboardOrigin: string | undefined;
  readonly hostScheme: "http" | "https";
  readonly auth: HubAuth;
  readonly now: () => number;
}

export function checkedInstance(headers: Headers, expected: string): void {
  const instanceId = headers.get("x-jig-instance-id");
  if (instanceId === null) return;
  if (!isId(instanceId)) throw new RequestRefusal("invalid-request");
  if (instanceId !== expected) throw new RequestRefusal("instance-mismatch");
}

function decimal(value: string | null, min: number): number {
  if (value === null || !/^[0-9]{1,16}$/.test(value)) {
    throw new RequestRefusal("invalid-request");
  }
  const integer = Number(value);
  if (!Number.isSafeInteger(integer) || integer < min)
    throw new RequestRefusal("invalid-request");
  return integer;
}

export function checkEpoch(headers: Headers, expected: number): void {
  if (decimal(headers.get("x-jig-recovery-epoch"), 0) !== expected) {
    throw new RequestRefusal("stale-recovery-epoch");
  }
}

function readHostIdentity(headers: Headers, recoveryEpoch: number) {
  const credentialId = headers.get("x-jig-credential-id");
  const incarnation = headers.get("x-jig-incarnation");
  if (
    !headers.has("x-jig-instance-id") ||
    !isId(credentialId) ||
    !isId(incarnation)
  ) {
    throw new RequestRefusal("invalid-request");
  }
  checkEpoch(headers, recoveryEpoch);
  const authorityGeneration = decimal(
    headers.get("x-jig-authority-generation"),
    1,
  );
  return { credentialId, incarnation, authorityGeneration };
}

function requireCurrentSignature(
  proof: HostSignatureProof,
  nowMs: number,
): void {
  if (!hostSignatureIsCurrent(proof, nowMs))
    throw new RequestRefusal("signature-expired");
}

function checkHostCredential(
  context: AuthContext,
  credential: HostCredential,
  path: string,
  incarnation: string,
): void {
  const { instanceId, now } = context;
  if (credential.instanceId !== instanceId)
    throw new RequestRefusal("instance-mismatch");
  const state: unknown = credential.state;
  if (state !== undefined && state !== "active") {
    if (state === "suspended") throw new RequestRefusal("credential-suspended");
    if (state !== "revoked" || path !== "/v1/leave")
      throw new RequestRefusal("credential-revoked");
  }
  if (
    credential.expiresAtMs !== undefined &&
    (!isNonNegativeInteger(credential.expiresAtMs) ||
      credential.expiresAtMs <= now())
  ) {
    throw new RequestRefusal("credential-revoked");
  }
  if (
    path !== "/v1/hello" &&
    path !== "/v1/leave" &&
    credential.incarnation !== incarnation
  ) {
    throw new RequestRefusal("incarnation-fenced");
  }
  if (credential.audience !== "host" && credential.audience !== "integration") {
    throw new RequestRefusal("outside-scope");
  }
}

export async function authenticateHost(
  context: AuthContext,
  target: RequestTarget,
  headers: Headers,
  body: Uint8Array,
  proof: HostSignatureProof,
  { signal, deadlineAtMs }: HubRequestDeadline,
): Promise<HubPrincipal> {
  const { instanceId, recoveryEpoch, now, auth } = context;
  const identity = readHostIdentity(headers, recoveryEpoch);
  requireCurrentSignature(proof, now());
  if (!hostContentDigestMatches(proof, body))
    throw new RequestRefusal("digest-mismatch");
  if (proof.keyId !== identity.credentialId)
    throw new RequestRefusal("signature-invalid");
  const credential = await auth.credential?.(
    { instanceId, credentialId: identity.credentialId, path: target.path },
    signal,
    deadlineAtMs,
  );
  signal.throwIfAborted();
  if (
    !credential ||
    !verifyHostSignature(
      proof,
      { ...target, scheme: context.hostScheme },
      headers,
      credential.publicKey,
    )
  ) {
    throw new RequestRefusal("signature-invalid");
  }
  checkHostCredential(context, credential, target.path, identity.incarnation);
  requireCurrentSignature(proof, now());
  const record = await auth.recordNonce?.(
    {
      instanceId,
      credentialId: identity.credentialId,
      recoveryEpoch,
      nonce: proof.nonce,
      retainUntilAtMs: proof.retainUntilAtMs,
    },
    signal,
    deadlineAtMs,
  );
  signal.throwIfAborted();
  if (record === "reused") throw new RequestRefusal("nonce-reused");
  if (record !== "recorded") throw new RequestRefusal("recovery-paused");
  requireCurrentSignature(proof, now());
  return {
    kind: "host",
    ...identity,
    audience: credential.audience,
  };
}

function cookieOf(
  headers: Headers,
  name: "__Host-jig_session" | "__Host-jig_flow",
): string | undefined {
  let token: string | undefined;
  for (const pair of headers.get("cookie")?.split(";") ?? []) {
    const cookie = pair.trim();
    if (!cookie.startsWith(`${name}=`)) continue;
    if (token !== undefined) throw new RequestRefusal("invalid-request");
    token = cookie.slice(name.length + 1);
  }
  return token || undefined;
}

/** What a sign-in route reads of the browser. Any other proof a request
 * carries, such as a front's, says nothing there. */
export const signInCookies = (headers: Headers) => ({
  flow: cookieOf(headers, "__Host-jig_flow"),
  session: cookieOf(headers, "__Host-jig_session"),
});

function verifyCsrf(
  headers: Headers,
  origin: string | undefined,
  expected: string | undefined,
): void {
  const token = headers.get("x-jig-csrf");
  if (!origin || headers.get("origin") !== origin || !token || !expected) {
    throw new RequestRefusal("csrf-failed");
  }
  const givenBytes = Buffer.from(token, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (
    givenBytes.length !== expectedBytes.length ||
    !timingSafeEqual(givenBytes, expectedBytes)
  ) {
    throw new RequestRefusal("csrf-failed");
  }
}

async function authenticateFeed(
  context: AuthContext,
  path: string,
  headers: Headers,
  { signal, deadlineAtMs }: HubRequestDeadline,
): Promise<{
  kind: "bearer" | "front";
  viewer: ViewerPrincipal | undefined;
}> {
  const { instanceId, auth } = context;
  const authorization = headers.get("authorization");
  const secret = headers.get("x-jig-front-secret");
  if (authorization !== null) {
    if (secret !== null) throw new RequestRefusal("invalid-request");
    const token = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(authorization)?.[1];
    return {
      kind: "bearer",
      viewer: token
        ? await auth.bearer?.({ instanceId, token, path }, signal, deadlineAtMs)
        : undefined,
    };
  }
  const viewer =
    secret && context.authMode !== "hub" && path !== "/mcp"
      ? await auth.front?.(
          { instanceId, secret, identity: headers.get("x-jig-viewer") },
          signal,
          deadlineAtMs,
        )
      : undefined;
  return { kind: "front", viewer };
}

export async function authenticateViewer(
  context: AuthContext,
  listener: Extract<HubListener, "feed" | "auth">,
  target: RequestTarget,
  headers: Headers,
  requiresCsrf: boolean,
  deadline: HubRequestDeadline,
): Promise<HubPrincipal> {
  const { instanceId, auth } = context;
  const { signal, deadlineAtMs } = deadline;
  let viewer: ViewerPrincipal | undefined;
  let kind: "session" | "front" | "bearer";
  if (listener === "auth") {
    if (target.path.startsWith("/feed/merge/") && headers.has("authorization"))
      throw new RequestRefusal("outside-scope");
    kind = "session";
    const token = cookieOf(headers, "__Host-jig_session");
    if (token)
      viewer = await auth.session?.(
        { instanceId, token, path: target.path },
        signal,
        deadlineAtMs,
      );
  } else {
    ({ kind, viewer } = await authenticateFeed(
      context,
      target.path,
      headers,
      deadline,
    ));
  }
  signal.throwIfAborted();
  if (!viewer) throw new RequestRefusal("unauthorized");
  if (viewer.instanceId !== instanceId)
    throw new RequestRefusal("instance-mismatch");
  if (kind !== "bearer" && requiresCsrf) {
    verifyCsrf(headers, context.dashboardOrigin, viewer.csrfToken);
  }
  return {
    kind,
    id: viewer.id,
    capabilities: [...viewer.capabilities],
    ...(viewer.session ? { session: viewer.session } : {}),
  };
}
