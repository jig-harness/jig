import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  generateIdentity,
  hashText,
  type HostIdentity,
  importRecipient,
  openIdentity,
  randomCode,
  randomToken,
  sealCredentials,
} from "./host-crypto.ts";
import {
  admitJoin,
  ensureIdentity,
  findJoin,
  getIdentity,
  openJoin,
  redeemJoin,
} from "./host-operations.ts";
import {
  asObject,
  CREDENTIAL_MS,
  JOIN_CODE,
  JOIN_MS,
  readJoin,
  readScope,
  VERSION_SKEW_MS,
  type HostScope,
} from "./host-wire.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import { codedResponse } from "./routes.ts";
import type { HubRequest, HubResponse } from "./serving.ts";
import type { StorageOperation, StoragePort } from "./storage.ts";
import type { UnitContext } from "./unit.ts";

export function hostJson(body: unknown): HubResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export async function loadIdentity(
  storage: StoragePort,
  context: UnitContext,
): Promise<Outcome<HostIdentity>> {
  const existing = await storage.run(
    context,
    DIRECTORY_PARTITION,
    getIdentity,
    null,
  );
  if (!existing.ok) return existing;
  if (existing.value !== null) return ok(await openIdentity(existing.value));
  const created = await storage.run(
    context,
    DIRECTORY_PARTITION,
    ensureIdentity,
    await generateIdentity(),
  );
  return created.ok ? ok(await openIdentity(created.value)) : created;
}

export interface JoinGrant {
  readonly code: string;
  readonly publicKey: string;
  readonly scope: HostScope;
  readonly expiresAt: number;
}

export function directory(storage: StoragePort, context: UnitContext) {
  return <Input, Result>(
    operation: StorageOperation<Input, Result>,
    input: Input,
  ) => storage.run(context, DIRECTORY_PARTITION, operation, input);
}

interface EnrollContext {
  readonly run: ReturnType<typeof directory>;
  readonly identity: HostIdentity;
  readonly request: HubRequest;
  readonly body: Record<string, unknown> | null;
  readonly releaseAt: number;
}

export async function startJoin({
  run,
  identity,
  request,
  body,
  releaseAt,
}: EnrollContext): Promise<Outcome<HubResponse>> {
  const address = request.address ?? "unknown";
  const admitted = await run(admitJoin, {
    address,
    id: crypto.randomUUID(),
    now: request.receivedAt,
  });
  if (!admitted.ok) return admitted;
  if (!admitted.value)
    return ok(
      codedResponse(
        429,
        "join-limit",
        "too many join requests from this address",
      ),
    );
  const value = body ? readJoin(body) : null;
  if (!value || !(await importRecipient(value.publicKey)))
    return ok(
      codedResponse(
        400,
        "invalid-join",
        "join requires a host identity, scope, version and public key",
      ),
    );
  if (Math.abs(releaseAt - value.releaseAt) > VERSION_SKEW_MS)
    return ok(
      codedResponse(
        409,
        "incompatible-version",
        "the host and hub releases are more than 60 days apart",
      ),
    );
  const pollToken = randomToken();
  const pollHash = await hashText(pollToken);
  const expiresAt = request.receivedAt + JOIN_MS;
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = randomCode();
    const opened = await run(openJoin, {
      code,
      pollHash,
      address,
      request: value,
      expiresAt,
    });
    if (!opened.ok) return opened;
    if (opened.value)
      return ok(
        hostJson({
          code,
          pollToken,
          fingerprint: identity.fingerprint,
          expiresAt,
        }),
      );
  }
  return failed("unavailable", "could not allocate a join code");
}

export async function pollJoin({
  run,
  request,
  body,
}: EnrollContext): Promise<Outcome<HubResponse>> {
  const pollToken = body?.pollToken;
  if (typeof pollToken !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(pollToken))
    return ok(
      codedResponse(400, "invalid-join", "join status requires its poll token"),
    );
  const found = await run(findJoin, {
    pollHash: await hashText(pollToken),
    now: request.receivedAt,
  });
  if (!found.ok) return found;
  return found.value
    ? found.value.refused
      ? ok(
          codedResponse(
            404,
            "join-unavailable",
            "the join is expired, used or refused",
          ),
        )
      : ok(hostJson({ grant: found.value.grant }))
    : ok(
        codedResponse(
          404,
          "join-unavailable",
          "the join is expired, used or refused",
        ),
      );
}

function invalidGrant() {
  return ok(
    codedResponse(
      403,
      "invalid-join-grant",
      "the grant is invalid, used or expired",
    ),
  );
}

async function readGrant(
  identity: HostIdentity,
  body: EnrollContext["body"],
  now: number,
) {
  const { grant, publicKey } = body ?? {};
  if (
    typeof grant !== "string" ||
    grant.length > 300_000 ||
    typeof publicKey !== "string" ||
    publicKey.length > 128
  )
    return null;
  const decoded = asObject(await identity.verifyGrant(grant));
  if (
    !decoded ||
    typeof decoded.code !== "string" ||
    !JOIN_CODE.test(decoded.code) ||
    decoded.publicKey !== publicKey ||
    typeof decoded.expiresAt !== "number" ||
    decoded.expiresAt <= now
  )
    return null;
  const scoped = asObject(decoded.scope);
  const scope = scoped ? readScope(scoped) : null;
  return scope ? { grant, publicKey, code: decoded.code, scope } : null;
}

export async function useJoin({
  run,
  identity,
  request,
  body,
}: EnrollContext): Promise<Outcome<HubResponse>> {
  const answers = await readGrant(identity, body, request.receivedAt);
  if (!answers) return invalidGrant();
  const { grant, publicKey, code, scope } = answers;
  const found = await run(findJoin, {
    code,
    now: request.receivedAt,
  });
  if (!found.ok) return found;
  if (
    !found.value ||
    found.value.grant !== grant ||
    found.value.request.publicKey !== publicKey
  )
    return invalidGrant();
  const recipient = await importRecipient(publicKey);
  if (!recipient) return invalidGrant();
  const host = (
    await hashText(
      JSON.stringify([found.value.request.machineId, found.value.request.user]),
    )
  ).slice(0, 32);
  const credential = randomToken();
  const watchCredential = randomToken();
  const expiresAt = request.receivedAt + CREDENTIAL_MS;
  const encrypted = await sealCredentials(recipient, {
    host,
    credential,
    watchCredential,
    expiresAt,
  });
  if (!encrypted) return invalidGrant();
  const consumed = await run(redeemJoin, {
    code,
    grant,
    now: request.receivedAt,
    host,
    request: found.value.request,
    scope,
    credentialHash: await hashText(credential),
    watchHash: await hashText(watchCredential),
    expiresAt,
  });
  return consumed.ok
    ? consumed.value
      ? ok(hostJson(encrypted))
      : invalidGrant()
    : consumed;
}
