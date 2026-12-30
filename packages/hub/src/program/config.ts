import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { readTrustRoot } from "@jig/protocol/rolling-upgrade";
import {
  DEFAULT_PUSH_TERM_DAYS,
  MAX_PUSH_TERM_DAYS,
} from "@jig/protocol/web-push";
import { parseRecoveryConnection } from "../recovery-log/postgres.ts";
import {
  bindAddress,
  isId,
  isNonNegativeInteger,
  isOrigin,
} from "../server/startup.ts";
import type { HubAddress, HubListener } from "../server/types.ts";
import { readRunOutLeads } from "./run-out-watch.ts";
import { readPayer } from "./payer.ts";
import { readSpendCaps } from "./spend-caps.ts";
import { sourceInstanceClaimKeysOption } from "./claim-keys.ts";
import { ConfigurationError, exact, path } from "./fields.ts";
import { readConnectors } from "./connectors-config.ts";
import { clientSecret, readOidc } from "./oidc-config.ts";
import { readSecretFile } from "./secret-file.ts";
import { loadOptionalVapidKey, type VapidKeyPair } from "../push/vapid.ts";
import { settingRows, trustsFrontIn } from "./setting-rows.ts";
import type { RolloutTrust } from "../storage/rollout-files.ts";
import {
  configuredSubjects,
  mergeRepositories,
  readRepositories,
  readSources,
  typedSources,
  readSourceSecrets,
  type SourceSecrets,
  jiraSubjects,
  registrySources,
} from "./sources-config.ts";
import { breakerRegistry } from "./source-breakers.ts";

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
function address(value: unknown, listener: HubListener): HubAddress {
  if (
    (listener === "feed" || listener === "auth") &&
    typeof value === "object" &&
    value !== null &&
    "path" in value
  ) {
    exact(value, ["path"]);
    const { path: socketPath } = value as { path: unknown };
    if (
      typeof socketPath !== "string" ||
      !socketPath.startsWith("/") ||
      socketPath.length > 4096
    )
      throw new ConfigurationError("Invalid listener address");
    return bindAddress({ path: socketPath }, listener);
  }
  exact(value, ["hostname", "port"]);
  const { hostname, port } = value as {
    hostname?: unknown;
    port?: unknown;
  };
  if (typeof hostname !== "string" || typeof port !== "number")
    throw new ConfigurationError("Invalid listener address");
  return bindAddress({ hostname, port }, listener);
}

/** Long enough that nobody who reaches the feed address can guess it. */
function readFrontSecret(file: string): string {
  const secret = readSecretFile(file).trim();
  if (secret.length < 32 || !/^[\x21-\x7e]+$/.test(secret))
    throw new ConfigurationError("Invalid front secret");
  return secret;
}

export function readConfig(file: string, command: "provision"): ProvisionConfig;
export function readConfig(file: string, command: "start"): Config;
export function readConfig(
  file: string,
  command: "start" | "provision",
): ProvisionConfig | Config {
  const input: unknown = JSON.parse(readFileSync(file, "utf8"));
  const config = readBase(input);
  // Provisioning needs none of the secrets that a Hub serves with.
  if (command === "provision") return config;
  return readSecrets(input as Record<string, unknown>, config);
}

/** What asking the running Hub on its administration socket takes. Another
 * account of this machine may ask too, such as root for the sign-ins it renews,
 * and the Hub's secrets are its own account's alone. So this opens no file but
 * the configuration. */
export function readAdministration(file: string) {
  const { instanceId, databasePath, databaseUrlFile, statePath } = Object(
    JSON.parse(readFileSync(file, "utf8")),
  ) as Record<string, unknown>;
  if (!isId(instanceId)) throw new ConfigurationError("Invalid instanceId");
  return {
    storage: {
      databasePath: path(
        databaseUrlFile === undefined ? databasePath : statePath,
      ),
      instance: { instanceId },
    },
  };
}

function dashboardHosts(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64 || !value.every(isId))
    throw new ConfigurationError("Invalid dashboardApprovalHosts");
  return value;
}

function agentQuestionsOption(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean")
    throw new ConfigurationError("Invalid agentQuestions");
  return value;
}

const DEFAULT_BACKUP_MIB = 100;

/** How much a backup writes in a second, so that the Hub's own writes do not
 * wait long behind it. */
function backupRate(value: unknown = DEFAULT_BACKUP_MIB): number {
  if (!isNonNegativeInteger(value) || value < 1 || value > 10_000)
    throw new ConfigurationError("Invalid backupMiBPerSecond");
  return value * 1024 * 1024;
}

function serviceWorkerOption(value: unknown): boolean {
  if (value === undefined) return true;
  if (typeof value !== "boolean")
    throw new ConfigurationError("Invalid serviceWorker");
  return value;
}

/** Days a device keeps its notices without a visit through the trusted front.
 * A Hub that trusts no front gives no device a term. */
function pushTerm(value: unknown, trustsFront: boolean): number {
  const days = value === undefined ? DEFAULT_PUSH_TERM_DAYS : value;
  if (!isNonNegativeInteger(days) || days < 1 || days > MAX_PUSH_TERM_DAYS)
    throw new ConfigurationError("Invalid pushFrontTermDays");
  return trustsFront ? days : 0;
}

const HOUR = 3_600_000;

/** The keys whose signed release files this Hub believes. A Hub that names none
 * takes part in no rolling upgrade. */
function readRollout(value: unknown): RolloutTrust | undefined {
  if (value === undefined) return undefined;
  exact(value, ["trustRoots", "revocationMaxAgeHours"]);
  const { trustRoots, revocationMaxAgeHours: hours } = value;
  if (!Array.isArray(trustRoots) || !trustRoots.length || trustRoots.length > 8)
    throw new ConfigurationError("Invalid rollout trustRoots");
  if (!isNonNegativeInteger(hours) || hours < 1 || hours > 24 * 30)
    throw new ConfigurationError("Invalid rollout revocationMaxAgeHours");
  const roots = trustRoots.map((written: unknown) => {
    const read = readTrustRoot(typeof written === "string" ? written : "");
    if (!read.ok)
      throw new ConfigurationError(
        `Invalid rollout trust root: ${read.reason}`,
      );
    return read.root;
  });
  return { roots, revocationMaxAgeMs: hours * HOUR };
}

/** Which fields name the database and the recovery log. */
function fileFields(input: Record<string, unknown>) {
  // The database is one file, or in PostgreSQL. The Hub then still keeps some
  // files of its own.
  const databaseFields =
    "databaseUrlFile" in input
      ? ["databaseUrlFile", "statePath"]
      : ["databasePath"];
  // The log is one file, or a PostgreSQL database that two roles connect to.
  const recoveryFields =
    "recoveryLogPath" in input
      ? [
          "recoveryLogPath",
          ...("recoveryCopyPath" in input ? ["recoveryCopyPath"] : []),
        ]
      : ["recoveryUrlFile", "recoveryOperatorUrlFile"];
  return { databaseFields, recoveryFields };
}

/** The fields that only some Hubs have, apart from those every Hub needs. */
function splitFields(value: unknown) {
  if (!value || typeof value !== "object")
    throw new ConfigurationError("Missing or unknown configuration field");
  // A Hub that reads no source, or serves no private connector, leaves the
  // field out.
  const {
    sources: sourceFields,
    connectors,
    dashboardApprovalHosts,
    agentQuestions,
    serviceWorker,
    pushFrontTermDays,
    rollout,
    sourceInstanceClaimKeys,
    spendCaps,
    payer,
    runOutWarning,
    backupMiBPerSecond,
    oidc,
    ...input
  } = value as Record<string, unknown>;
  const sources =
    sourceFields === undefined ? undefined : readSources(sourceFields);
  if (sources) breakerRegistry(sources);
  // Only a Hub that trusts a front needs the secret that proves it.
  const trustsFront = trustsFrontIn(input);
  return {
    sources,
    connectors: readConnectors(connectors, readRepositories(sources)),
    input,
    ...fileFields(input),
    dashboardApprovalHosts: dashboardHosts(dashboardApprovalHosts),
    agentQuestions: agentQuestionsOption(agentQuestions),
    serviceWorker: serviceWorkerOption(serviceWorker),
    pushFrontTermDays: pushTerm(pushFrontTermDays, trustsFront),
    rollout: readRollout(rollout),
    sourceInstanceClaimKeys: sourceInstanceClaimKeysOption(
      sourceInstanceClaimKeys,
      sources ? configuredSubjects(sources) : [],
    ),
    spendCaps: readSpendCaps(spendCaps),
    payingAccounts: readPayer(payer),
    runOutLeads: readRunOutLeads(runOutWarning),
    backupBytesPerSecond: backupRate(backupMiBPerSecond),
    oidc: readOidc(oidc, input),
    trustsFront,
  };
}

function readRecoveryPaths(input: Record<string, unknown>) {
  const recoveryLogPath =
    input.recoveryLogPath === undefined
      ? undefined
      : path(input.recoveryLogPath);
  const recoveryCopyPath =
    input.recoveryCopyPath === undefined
      ? undefined
      : path(input.recoveryCopyPath);
  if (recoveryLogPath !== undefined && recoveryCopyPath === recoveryLogPath)
    throw new ConfigurationError(
      "recoveryCopyPath must differ from recoveryLogPath",
    );
  return { recoveryLogPath, recoveryCopyPath };
}

/** Provisioning makes the database too, so it reads this connection as well. */
function readDatabase({
  databasePath,
  databaseUrlFile,
  statePath,
}: Record<string, unknown>) {
  if (databaseUrlFile === undefined)
    return { databasePath: path(databasePath) };
  const url = readSecretFile(path(databaseUrlFile)).trim();
  parseRecoveryConnection(url);
  return { databasePath: path(statePath), postgres: { url } };
}

function readBase(value: unknown) {
  const {
    sources,
    connectors,
    input,
    databaseFields,
    recoveryFields,
    trustsFront,
    dashboardApprovalHosts,
    agentQuestions,
    serviceWorker,
    pushFrontTermDays,
    rollout,
    sourceInstanceClaimKeys,
    spendCaps,
    payingAccounts,
    runOutLeads,
    backupBytesPerSecond,
    oidc,
  } = splitFields(value);
  exact(input, [
    ...(trustsFront ? ["frontSecretFile"] : []),
    "instanceId",
    "generation",
    ...databaseFields,
    "signingKeyFile",
    ...recoveryFields,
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
  const signingKeyFile = path(input.signingKeyFile);
  const { recoveryLogPath, recoveryCopyPath } = readRecoveryPaths(input);
  const config = {
    signingKeyFile,
    storage: {
      ...readDatabase(input),
      instance: {
        instanceId,
        generation,
        manifestDigest: expectedManifestDigest,
      },
      registrySources: registrySources(sources),
      ...jiraSubjects(sources),
      pickupLabels: typedSources(sources ?? {}).flatMap(
        ({ pickupLabel = [] }) => pickupLabel,
      ),
      repositories: mergeRepositories(sources),
      sourceInstanceClaimKeys,
      spendCaps,
      ...(payingAccounts ? { payingAccounts } : {}),
    },
    recoveryLogPath,
    recoveryCopyPath,
    expectedManifestDigest,
    expectedPackageDigest: digest(input.expectedPackageDigest),
    compatiblePackageDigests: digests(input.compatiblePackageDigests),
    expectedRelayDigest: digest(input.expectedRelayDigest),
    relayPath: path(input.relayPath),
    shutdownMs,
    sources,
    dashboardApprovalHosts,
    agentQuestions,
    pushFrontTermDays,
    runOutLeads,
    backupBytesPerSecond,
    rollout,
    oidc,
    connectors,
    /** What an export of the settings may tell. */
    settings: settingRows(value as Readonly<Record<string, unknown>>),
    server: {
      instanceId,
      authMode,
      dashboardOrigin,
      serviceWorker,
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
  // Provisioning opens none of these, but still requires well-formed paths.
  for (const field of [
    "signingKeyFile",
    ...recoveryFields,
    ...(trustsFront ? ["frontSecretFile"] : []),
  ])
    path(input[field]);
  return config;
}

/** Read the two connections of a log in PostgreSQL. */
function readConnections(input: Record<string, unknown>): RecoverySource {
  const recoveryUrlFile = path(input.recoveryUrlFile);
  const recoveryOperatorUrlFile = path(input.recoveryOperatorUrlFile);
  // The operator role only advances the fence at start. Its connection string
  // is read where it is used and not kept in the configuration.
  const readOperatorUrl = () => {
    const url = readSecretFile(recoveryOperatorUrlFile).trim();
    parseRecoveryConnection(url);
    return url;
  };
  const url = readSecretFile(recoveryUrlFile).trim();
  parseRecoveryConnection(url);
  readOperatorUrl();
  return { url, readOperatorUrl };
}

function readSecrets(
  input: Record<string, unknown>,
  config: ProvisionConfig,
): Config {
  const signingKey = createPrivateKey(readSecretFile(config.signingKeyFile));
  if (signingKey.asymmetricKeyType !== "ed25519")
    throw new ConfigurationError("Invalid signing key");
  const vapidKey = loadOptionalVapidKey(config.signingKeyFile);
  const { recoveryLogPath, recoveryCopyPath } = config;
  const recovery = recoveryLogPath
    ? {
        logPath: recoveryLogPath,
        ...(recoveryCopyPath === undefined
          ? {}
          : { copyPath: recoveryCopyPath }),
      }
    : readConnections(input);
  const { authMode } = config.server;
  return {
    ...config,
    signingKey,
    ...(vapidKey ? { vapidKey } : {}),
    recovery,
    ...(authMode === "hub"
      ? {}
      : { frontSecret: readFrontSecret(path(input.frontSecretFile)) }),
    ...(config.oidc
      ? {
          oidcClientSecret: clientSecret(
            readSecretFile(config.oidc.clientSecretFile, 0o600),
          ),
        }
      : {}),
    sourceSecrets:
      config.sources === undefined
        ? undefined
        : readSourceSecrets(config.sources),
  };
}

/** Where the Hub finds its recovery log. */
export type RecoverySource =
  | { readonly logPath: string; readonly copyPath?: string }
  | { readonly url: string; readonly readOperatorUrl: () => string };

export type ProvisionConfig = ReturnType<typeof readBase>;
export interface Config extends ProvisionConfig {
  readonly signingKey: KeyObject;
  readonly vapidKey?: VapidKeyPair;
  readonly frontSecret?: string;
  readonly oidcClientSecret?: string;
  readonly recovery: RecoverySource;
  readonly sourceSecrets: SourceSecrets | undefined;
}
