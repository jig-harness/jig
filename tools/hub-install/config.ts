// Scope: the two JSON files the installed programs read. They hold paths and
// approved digests, never secret values. Each file is written once whole, and
// an existing file is kept only when every field this installer owns matches.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import { artifactDigest } from "../packages/evidence.ts";
import { writeWhole } from "./commands.ts";
import {
  DASHBOARD_PORT,
  DEFAULT_PORTS,
  type HubInstallPaths,
} from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface ListenerPorts {
  readonly webhooks: number;
  readonly host: number;
}

export interface HubConfigDocument {
  readonly [key: string]: unknown;
  readonly instanceId: string;
  readonly generation: number;
  readonly databasePath: string;
  readonly recoveryLogPath: string;
  readonly signingKeyFile: string;
  readonly expectedManifestDigest: string;
  readonly expectedPackageDigest: string;
  readonly compatiblePackageDigests: readonly string[];
  readonly expectedRelayDigest: string;
  readonly relayPath: string;
  readonly authMode: "front" | "both";
  readonly dashboardOrigin: string;
  readonly frontSecretFile: string;
  readonly listeners: {
    readonly webhooks: {
      readonly hostname: "127.0.0.1";
      readonly port: number;
    };
    readonly host: { readonly hostname: "127.0.0.1"; readonly port: number };
    readonly feed: { readonly path: string };
    readonly auth?: { readonly path: string };
  };
  /** How the company's people sign in, once that is turned on. */
  readonly oidc?: Readonly<Record<string, unknown>>;
  readonly shutdownMs: number;
}

export interface FrontConfigDocument {
  readonly [key: string]: unknown;
  readonly hubUrl: string;
  readonly hubSocketPath: string;
  readonly hubAuthSocketPath?: string;
  readonly dashboardOrigin: string;
  readonly frontSecretFile: string;
  readonly socketPath: string;
}

export interface InstallDigests {
  readonly manifest: string;
  readonly hub: string;
  readonly dispatcher: string;
  readonly relay: string;
}

export function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HubInstallError(`${path} is not valid JSON`);
  }
}

export function installDigests(installed: string): InstallDigests {
  const manifestPath = `${installed}/harness/manifest.json`;
  if (!existsSync(manifestPath))
    throw new HubInstallError(`The built harness has no ${manifestPath}`);
  const manifest = createHash("sha256")
    .update(readFileSync(manifestPath))
    .digest("hex");
  for (const name of ["hub", "dispatcher", "app"])
    if (!existsSync(`${installed}/${name}`))
      throw new HubInstallError(`The installed programs have no ${name}`);
  return {
    manifest,
    hub: artifactDigest(`${installed}/hub`),
    dispatcher: artifactDigest(`${installed}/dispatcher`),
    relay: artifactDigest(`${installed}/app`),
  };
}

function loopbackPort(value: unknown, name: string): number {
  if (!isRecord(value) || value.hostname !== "127.0.0.1")
    throw new HubInstallError(`Existing ${name} listener is not on 127.0.0.1`);
  const { port } = value;
  if (
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new HubInstallError(`Existing ${name} listener has no port`);
  return port;
}

/** Read ports from an existing configuration, when it has a usable pair. */
export function existingPorts(document: unknown): ListenerPorts | undefined {
  if (!isRecord(document) || !isRecord(document.listeners)) return undefined;
  const listeners = document.listeners;
  try {
    return {
      webhooks: loopbackPort(listeners.webhooks, "webhooks"),
      host: loopbackPort(listeners.host, "host"),
    };
  } catch {
    throw new HubInstallError(
      "Existing hub configuration has invalid listeners",
    );
  }
}

export async function choosePorts(): Promise<ListenerPorts> {
  return { ...DEFAULT_PORTS };
}

export function hubConfigDocument(input: {
  readonly installed: string;
  readonly paths: HubInstallPaths;
  readonly digests: InstallDigests;
  readonly ports: ListenerPorts;
  readonly dashboardOrigin: string;
  readonly oidc?: Readonly<Record<string, unknown>> | undefined;
}): HubConfigDocument {
  const { installed, paths, digests, ports, dashboardOrigin, oidc } = input;
  return {
    instanceId: "hub",
    generation: 1,
    databasePath: paths.database,
    recoveryLogPath: paths.recoveryLog,
    signingKeyFile: paths.signingKey,
    expectedManifestDigest: digests.manifest,
    expectedPackageDigest: digests.hub,
    compatiblePackageDigests: [digests.dispatcher],
    expectedRelayDigest: digests.relay,
    relayPath: `${installed}/app`,
    authMode: oidc ? "both" : "front",
    dashboardOrigin,
    frontSecretFile: paths.frontSecret,
    listeners: {
      webhooks: { hostname: "127.0.0.1", port: ports.webhooks },
      host: { hostname: "127.0.0.1", port: ports.host },
      feed: { path: paths.feedSocket },
      ...(oidc ? { auth: { path: paths.authSocket } } : {}),
    },
    ...(oidc ? { oidc } : {}),
    shutdownMs: 10_000,
  };
}

export function frontConfigDocument(input: {
  readonly paths: HubInstallPaths;
  readonly dashboardOrigin: string;
  readonly companySignIn?: boolean;
}): FrontConfigDocument {
  return {
    hubUrl: "http://127.0.0.1:8082",
    hubSocketPath: input.paths.feedSocket,
    ...(input.companySignIn
      ? { hubAuthSocketPath: input.paths.authSocket }
      : {}),
    dashboardOrigin: input.dashboardOrigin,
    frontSecretFile: input.paths.frontSecret,
    socketPath: input.paths.frontSocket,
  };
}

function matchesOwned(
  actual: Record<string, unknown>,
  expected: Record<string, unknown>,
): boolean {
  for (const [key, value] of Object.entries(expected))
    if (!isDeepStrictEqual(actual[key], value)) return false;
  return true;
}

export function checkHubConfig(
  existing: unknown,
  expected: HubConfigDocument,
): void {
  if (!isRecord(existing))
    throw new HubInstallError("Existing hub configuration is not an object");
  if (!matchesOwned(existing, expected as unknown as Record<string, unknown>))
    throw new HubInstallError(
      "Existing hub configuration does not match this installation",
    );
}

export function checkFrontConfig(
  existing: unknown,
  expected: FrontConfigDocument,
): void {
  if (!isRecord(existing))
    throw new HubInstallError("Existing front configuration is not an object");
  if (!matchesOwned(existing, expected as unknown as Record<string, unknown>))
    throw new HubInstallError(
      "Existing front configuration does not match this installation",
    );
}

/** The existing document with company sign-in turned on, or undefined when it
 * has it or is not what this installer wrote. Everything else in it stays,
 * such as the sources of a later step. */
export function turnedOn(
  existing: unknown,
  before: HubConfigDocument | FrontConfigDocument,
  after: HubConfigDocument | FrontConfigDocument,
): Record<string, unknown> | undefined {
  if (!isRecord(existing) || matchesOwned(existing, after)) return undefined;
  const added = Object.keys(after).filter((key) => !(key in before));
  if (!matchesOwned(existing, before) || added.some((key) => key in existing))
    return undefined;
  return { ...existing, ...after };
}

export function writeConfigFile(
  path: string,
  document: object,
  uid: number | undefined = process.getuid?.(),
): void {
  writeWhole(path, `${JSON.stringify(document, null, 2)}\n`, {
    mode: 0o644,
    ...(uid === undefined
      ? {}
      : { uid, gid: uid === 0 ? 0 : (process.getgid?.() ?? 0) }),
  });
}

export function dashboardOriginFor(dnsName: string): string {
  const host = dnsName.replace(/\.$/, "").toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/.test(host))
    throw new HubInstallError(
      `Tailscale gave no usable machine name: ${dnsName}`,
    );
  return `https://${host}:${DASHBOARD_PORT}`;
}
