import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseRecoveryConnection } from "../recovery-log/postgres.ts";
import {
  bindAddress,
  isId,
  isNonNegativeInteger,
  isOrigin,
} from "../server/startup.ts";
import type { HubListener } from "../server/types.ts";

class ConfigurationError extends Error {}

function exact(
  value: unknown,
  keys: string[],
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(value, k))
  )
    throw new ConfigurationError("Missing or unknown configuration field");
}
function path(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0"))
    throw new ConfigurationError("Invalid absolute path");
  return value;
}
function digest(value: unknown): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
    throw new ConfigurationError("Invalid digest");
  return value;
}
/** The host packages the release manifest lists beside this Hub. */
function digests(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > 64)
    throw new ConfigurationError("Invalid package digests");
  return value.map(digest);
}
function address(value: unknown, listener: HubListener) {
  exact(value, ["hostname", "port"]);
  const { hostname, port } = value;
  if (typeof hostname !== "string" || typeof port !== "number")
    throw new ConfigurationError("Invalid listener address");
  return bindAddress({ hostname, port }, listener);
}

/** Long enough that nobody who reaches the feed address can guess it. */
function secret(value: unknown): string {
  const content = readFileSync(path(value), "utf8").trim();
  if (content.length < 32 || !/^[\x21-\x7e]+$/.test(content))
    throw new ConfigurationError("Invalid front secret");
  return content;
}

export function readConfig(file: string) {
  const input: unknown = JSON.parse(readFileSync(file, "utf8"));
  // Only a Hub that trusts a front needs the secret that proves it.
  const trustsFront =
    !!input &&
    typeof input === "object" &&
    "authMode" in input &&
    input.authMode !== "hub";
  exact(input, [
    ...(trustsFront ? ["frontSecretFile"] : []),
    "instanceId",
    "generation",
    "databasePath",
    "signingKeyFile",
    "recoveryUrlFile",
    "recoveryOperatorUrlFile",
    "authMode",
    "dashboardOrigin",
    "listeners",
    "shutdownMs",
    "expectedPackageDigest",
    "compatiblePackageDigests",
    "expectedManifestDigest",
    "relayPath",
    "expectedRelayDigest",
  ]);
  const {
    instanceId,
    generation,
    authMode,
    dashboardOrigin,
    listeners,
    shutdownMs,
  } = input;
  if (
    !isId(instanceId) ||
    !isNonNegativeInteger(generation) ||
    generation === 0 ||
    (authMode !== "both" && authMode !== "front" && authMode !== "hub") ||
    typeof dashboardOrigin !== "string" ||
    !isOrigin(dashboardOrigin) ||
    !isNonNegativeInteger(shutdownMs) ||
    shutdownMs < 1 ||
    shutdownMs > 2_147_483_647
  )
    throw new ConfigurationError("Invalid Hub configuration");
  exact(
    listeners,
    authMode === "front"
      ? ["webhooks", "feed", "host"]
      : ["webhooks", "feed", "host", "auth"],
  );
  const expectedManifestDigest = digest(input.expectedManifestDigest);
  const config = {
    storage: {
      databasePath: path(input.databasePath),
      instance: {
        instanceId,
        generation,
        manifestDigest: expectedManifestDigest,
      },
    },
    expectedManifestDigest,
    expectedPackageDigest: digest(input.expectedPackageDigest),
    compatiblePackageDigests: digests(input.compatiblePackageDigests),
    expectedRelayDigest: digest(input.expectedRelayDigest),
    relayPath: path(input.relayPath),
    ...(trustsFront ? { frontSecret: secret(input.frontSecretFile) } : {}),
    shutdownMs,
    server: {
      instanceId,
      authMode,
      dashboardOrigin,
      listeners: {
        webhooks: address(listeners.webhooks, "webhooks"),
        feed: address(listeners.feed, "feed"),
        host: address(listeners.host, "host"),
        ...(authMode === "front"
          ? {}
          : { auth: address(listeners.auth, "auth") }),
      },
    },
  } as const;
  const recoveryUrlFile = path(input.recoveryUrlFile);
  const signingKeyFile = path(input.signingKeyFile);
  const signingKey = createPrivateKey(readFileSync(signingKeyFile));
  if (signingKey.asymmetricKeyType !== "ed25519")
    throw new ConfigurationError("Invalid signing key");
  const recoveryUrl = readFileSync(recoveryUrlFile, "utf8").trim();
  parseRecoveryConnection(recoveryUrl);
  // The operator role only advances the fence at start, then is closed.
  const recoveryOperatorUrl = readFileSync(
    path(input.recoveryOperatorUrlFile),
    "utf8",
  ).trim();
  parseRecoveryConnection(recoveryOperatorUrl);
  return { ...config, signingKey, recoveryUrl, recoveryOperatorUrl };
}

export type Config = ReturnType<typeof readConfig>;
