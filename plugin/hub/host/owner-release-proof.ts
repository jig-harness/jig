import { createHash, createPublicKey, verify } from "node:crypto";
import { attempt } from "../../shared/outcome.ts";
import { asObject, HOST_ID, repoSlug } from "../core/host-wire.ts";
import {
  OWNER_EPOCH,
  ownerReleaseMessage,
  type OwnerReleaseProof,
} from "../core/owner-proof.ts";
import { isHubFingerprint } from "./client.ts";

function parse(value: unknown): OwnerReleaseProof | null {
  const body = asObject(value);
  if (body === null) return null;
  const {
    repository,
    generation,
    host,
    machineId,
    fingerprint,
    epoch,
    expiresAt,
    credentialHash,
    watchHash,
  } = body;
  if (
    typeof repository !== "string" ||
    repoSlug(repository) !== repository ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    typeof expiresAt !== "number" ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt < 1 ||
    typeof host !== "string" ||
    !HOST_ID.test(host) ||
    typeof machineId !== "string" ||
    machineId.length < 1 ||
    machineId.length > 128 ||
    typeof epoch !== "string" ||
    !OWNER_EPOCH.test(epoch) ||
    !isHubFingerprint(fingerprint) ||
    !isHubFingerprint(credentialHash) ||
    !isHubFingerprint(watchHash)
  )
    return null;
  return {
    repository,
    generation,
    host,
    machineId,
    fingerprint,
    epoch,
    expiresAt,
    credentialHash,
    watchHash,
  };
}

/** Verify the signed handoff against the locally pinned public-key fingerprint. */
export function readOwnerReleaseProof(
  proof: string,
  fingerprint: string,
): OwnerReleaseProof | null {
  if (proof.length > 2_048) return null;
  const [body, key, signature, extra] = proof.split(".");
  if (
    body === undefined ||
    !/^[A-Za-z0-9_-]+$/.test(body) ||
    key === undefined ||
    !/^[A-Za-z0-9_-]{59}$/.test(key) ||
    signature === undefined ||
    !/^[A-Za-z0-9_-]{86}$/.test(signature) ||
    extra !== undefined
  )
    return null;
  const checked = attempt(
    "invalid",
    "the owner release proof does not verify",
    () => {
      const bytes = Buffer.from(key, "base64url");
      if (createHash("sha256").update(bytes).digest("hex") !== fingerprint)
        return null;
      const publicKey = createPublicKey({
        key: bytes,
        format: "der",
        type: "spki",
      });
      if (
        publicKey.asymmetricKeyType !== "ed25519" ||
        !verify(
          null,
          Buffer.from(ownerReleaseMessage(body)),
          publicKey,
          Buffer.from(signature, "base64url"),
        )
      )
        return null;
      const parsed = parse(
        JSON.parse(Buffer.from(body, "base64url").toString("utf8")),
      );
      return parsed?.fingerprint === fingerprint ? parsed : null;
    },
  );
  return checked.ok ? checked.value : null;
}
