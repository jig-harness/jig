import { validDigest } from "../recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
} from "../recovery-log/port.ts";
import { HUB_SCHEMA_VERSION } from "../storage/version.ts";
import type {
  HubAddress,
  HubAuthMode,
  HubListener,
  HubOptions,
  HubStartupEvidence,
  HubStartupFailureCode,
} from "./types.ts";

/** Startup validation control flow caught by startHub. */
export class HubStartupError extends Error {
  override name = "HubStartupError";
  readonly code: HubStartupFailureCode;

  constructor(code: HubStartupFailureCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value);

export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function digestHex(value: string): string | undefined {
  return /^(?:sha256:)?([a-f0-9]{64})$/.exec(value)?.[1];
}

const isCheckpoint = (
  position: RecoveryCheckpoint | null | undefined,
): boolean =>
  position != null &&
  isNonNegativeInteger(position.seq) &&
  validDigest(position.digest) &&
  (position.seq === 0) ===
    (position.digest === EMPTY_RECOVERY_CHECKPOINT.digest);

export function isOrigin(value: string): boolean {
  const url = URL.parse(value);
  return (
    (url?.protocol === "https:" || url?.protocol === "http:") &&
    url.origin === value
  );
}

export function bindAddress(
  address: HubAddress | undefined,
  listener: HubListener,
): HubAddress {
  if (!address || typeof address !== "object")
    throw new HubStartupError(
      "invalid-configuration",
      `Invalid ${listener} address`,
    );
  if ("path" in address) {
    if (
      // Only a front on this machine reads these two.
      (listener !== "feed" && listener !== "auth") ||
      typeof address.path !== "string" ||
      !address.path.startsWith("/") ||
      address.path.length < 2 ||
      address.path.length > 4096 ||
      /\0/.test(address.path)
    ) {
      throw new HubStartupError(
        "invalid-configuration",
        `Invalid ${listener} address`,
      );
    }
    return { path: address.path };
  }
  if (
    typeof address.hostname !== "string" ||
    !/^[a-zA-Z0-9.:%_-]+$/.test(address.hostname) ||
    !isNonNegativeInteger(address.port) ||
    address.port > 65535
  ) {
    throw new HubStartupError(
      "invalid-configuration",
      `Invalid ${listener} address`,
    );
  }
  return { hostname: address.hostname, port: address.port };
}

function checkStorageEvidence(
  startup: HubStartupEvidence,
  recoveryEpoch: number,
): void {
  if (startup.schemaVersion !== HUB_SCHEMA_VERSION) {
    throw new HubStartupError(
      "schema-incompatible",
      "The Hub storage schema version is unsupported",
    );
  }
  const {
    local,
    anchor,
    recoveryEpoch: anchorEpoch,
    quarantineEndsAtMs,
  } = startup.recovery;
  if (
    anchorEpoch !== recoveryEpoch ||
    (quarantineEndsAtMs !== null &&
      !isNonNegativeInteger(quarantineEndsAtMs)) ||
    !isCheckpoint(local) ||
    !isCheckpoint(anchor) ||
    local.seq !== anchor.seq ||
    local.digest !== anchor.digest
  ) {
    throw new HubStartupError(
      "recovery-unsafe",
      "The local recovery position does not match the independent head",
    );
  }
}

export function checkStartup(options: HubOptions): {
  authMode: HubAuthMode;
  addresses: ReadonlyMap<HubListener, HubAddress>;
  compatibleDigests: ReadonlySet<string>;
  expectedManifestDigest: string;
} {
  const { startup, instanceId, recoveryEpoch } = options;
  const authMode = options.authMode ?? "front";
  if (
    !isId(instanceId) ||
    !isNonNegativeInteger(recoveryEpoch) ||
    !["front", "hub", "both"].includes(authMode) ||
    (options.dashboardOrigin !== undefined &&
      !isOrigin(options.dashboardOrigin))
  ) {
    throw new HubStartupError(
      "invalid-configuration",
      "Invalid Hub identity, mode or origin",
    );
  }
  const expected = digestHex(startup.expectedPackageDigest);
  if (!expected || digestHex(startup.packageDigest) !== expected) {
    throw new HubStartupError(
      "package-incompatible",
      "The installed Hub digest is outside the release manifest",
    );
  }
  const expectedManifestDigest = digestHex(startup.expectedManifestDigest);
  if (!expectedManifestDigest) {
    throw new HubStartupError(
      "package-incompatible",
      "The release manifest digest is invalid",
    );
  }
  checkStorageEvidence(startup, recoveryEpoch);
  if (
    options.authority &&
    (options.authority.fence.instanceId !== instanceId ||
      options.authority.fence.recoveryEpoch !== recoveryEpoch)
  ) {
    throw new HubStartupError(
      "recovery-unsafe",
      "The signing authority serves another instance or recovery epoch",
    );
  }
  const compatibleDigests = new Set([expected]);
  for (const digest of startup.compatiblePackageDigests ?? []) {
    const hex = digestHex(digest);
    if (!hex) {
      throw new HubStartupError(
        "package-incompatible",
        "The release manifest has an invalid peer digest",
      );
    }
    compatibleDigests.add(hex);
  }
  const addresses = new Map<HubListener, HubAddress>([
    ["webhooks", bindAddress(options.listeners.webhooks, "webhooks")],
    ["host", bindAddress(options.listeners.host, "host")],
    ["feed", bindAddress(options.listeners.feed, "feed")],
  ]);
  if (authMode !== "front") {
    addresses.set("auth", bindAddress(options.listeners.auth, "auth"));
  }
  return { authMode, addresses, compatibleDigests, expectedManifestDigest };
}
