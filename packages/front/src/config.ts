// Scope: what the front reads at start, and the private socket it opens.
import { lstatSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { CertificateFiles } from "./certificate.ts";
import {
  FrontError,
  ours,
  readPrivate,
  refuseShared,
  verifyHubSocket,
} from "./files.ts";
import type { FrontOptions } from "./front.ts";

/** Behind Tailscale Serve, which brings the certificate and the name. */
interface ServeConfig extends FrontOptions {
  readonly socketPath: string;
}

/** Under a name the owner owns, on the private network's own address. */
export interface OwnNameConfig extends FrontOptions, CertificateFiles {
  readonly listenAddress: string;
  /** Tailscale's local socket, which says who is at an address. */
  readonly tailscaleSocket: string;
}

const COMMON = ["dashboardOrigin", "frontSecretFile", "hubUrl"];
const SERVE = [...COMMON, "socketPath"];
const OWN_NAME = [
  ...COMMON,
  "certificateFile",
  "keyFile",
  "listenAddress",
  "tailscaleSocket",
];

/** The client ID of the Hub's GitHub App, for the dashboard's sign-in. */
const OPTIONAL = "githubAppClientId";
/** The Hub's private Unix feed socket, instead of a loopback port. */
const HUB_SOCKET = "hubSocketPath";
const EXTRA = new Set([OPTIONAL, HUB_SOCKET]);

function readFields(file: string): Record<string, string> {
  const value = JSON.parse(readFileSync(file, "utf8")) ?? {};
  const named = Object.keys(value).filter((key) => !EXTRA.has(key));
  const has = (fields: string[]) =>
    named.length === fields.length &&
    fields.every((field) => typeof value[field] === "string");
  const clientId = value[OPTIONAL];
  if (
    clientId !== undefined &&
    (typeof clientId !== "string" || !/^[A-Za-z0-9.]{1,64}$/.test(clientId))
  )
    throw new FrontError(`${OPTIONAL} must be the App's client ID`);
  const hubSocketPath = value[HUB_SOCKET];
  if (hubSocketPath !== undefined && typeof hubSocketPath !== "string")
    throw new FrontError(`${HUB_SOCKET} must be an absolute path`);
  if (!has(SERVE) && !has(OWN_NAME))
    throw new FrontError(
      `${file} must have exactly: ${SERVE.join(", ")}; or, for a name of your own: ${OWN_NAME.join(", ")}; and may have ${OPTIONAL} or ${HUB_SOCKET}`,
    );
  return value;
}

function origin(name: string, value: string, loopback: boolean): string {
  const url = URL.canParse(value) ? new URL(value) : undefined;
  if (
    !url ||
    url.origin !== value ||
    (loopback && !["127.0.0.1", "[::1]"].includes(url.hostname)) ||
    (loopback && url.protocol !== "http:")
  )
    throw new FrontError(
      loopback
        ? `${name} must be a loopback origin such as http://127.0.0.1:8082`
        : `${name} must be an origin such as https://host.example.ts.net`,
    );
  return value;
}

function readSecret(file: string): string {
  const secret = readPrivate(file).trim();
  if (!/^[\x21-\x7e]{32,}$/.test(secret))
    throw new FrontError(`${file} needs 32 or more printable characters`);
  return secret;
}

export function readConfig(file: string): ServeConfig | OwnNameConfig {
  const fields = readFields(file);
  const { dashboardOrigin = "", frontSecretFile = "", hubUrl = "" } = fields;
  for (const [name, value] of Object.entries(fields))
    if (/(?:File|Path|Socket)$/.test(name) && !isAbsolute(value))
      throw new FrontError(`${name} must be absolute`);
  if (fields[HUB_SOCKET] !== undefined)
    verifyHubSocket(fields[HUB_SOCKET], false);
  const common = {
    ...(fields[OPTIONAL] === undefined
      ? {}
      : { githubAppClientId: fields[OPTIONAL] }),
    ...(fields[HUB_SOCKET] === undefined
      ? {}
      : { hubSocketPath: fields[HUB_SOCKET] }),
    dashboardOrigin: origin("dashboardOrigin", dashboardOrigin, false),
    hubUrl: origin("hubUrl", hubUrl, true),
    secret: readSecret(frontSecretFile),
  };
  if (fields.socketPath !== undefined)
    return { ...common, socketPath: fields.socketPath };
  const {
    certificateFile = "",
    keyFile = "",
    listenAddress = "",
    tailscaleSocket = "",
  } = fields;
  if (!dashboardOrigin.startsWith("https:"))
    throw new FrontError("dashboardOrigin must start with https://");
  // Whoever answers on this socket says who everyone is.
  refuseShared(dirname(tailscaleSocket));
  return {
    ...common,
    certificateFile,
    keyFile,
    listenAddress,
    tailscaleSocket,
  };
}

/** Whoever reaches the socket can name any person. Its directory is therefore
 * private: besides this account only root enters, which runs Tailscale. */
export function privateSocket(path: string): string {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { mode, uid } = lstatSync(directory);
  if (!ours(uid) || (mode & 0o170777) !== 0o040700)
    throw new FrontError(`${directory} must be yours and private (mode 700)`);
  refuseShared(directory);
  const left = lstatSync(path, { throwIfNoEntry: false });
  if (left && !left.isSocket())
    throw new FrontError(`${path} exists and is not a socket`);
  // A front that was killed leaves its socket behind.
  rmSync(path, { force: true });
  return path;
}
