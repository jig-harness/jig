// Scope: what the front reads at start, and the private socket it opens.
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { FrontOptions } from "./front.ts";

/** A start the front refuses. Its message never holds the secret. */
class FrontError extends Error {
  override name = "FrontError";
}

export interface FrontConfig extends FrontOptions {
  readonly socketPath: string;
}

const FIELDS = [
  "dashboardOrigin",
  "frontSecretFile",
  "hubUrl",
  "socketPath",
] as const;

function readFields(file: string): Record<(typeof FIELDS)[number], string> {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).sort().join() !== FIELDS.join() ||
    Object.values(value).some((field) => typeof field !== "string")
  )
    throw new FrontError(`${file} must have exactly: ${FIELDS.join(", ")}`);
  return value as Record<(typeof FIELDS)[number], string>;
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

const ours = (uid: number) => uid === (process.getuid?.() ?? uid);

function readSecret(file: string): string {
  const fd = openSync(file, "r");
  try {
    const { mode, uid } = fstatSync(fd);
    if (!ours(uid) || mode & 0o077)
      throw new FrontError(`${file} must be yours and private (mode 600)`);
    const secret = readFileSync(fd, "utf8").trim();
    if (!/^[\x21-\x7e]{32,}$/.test(secret))
      throw new FrontError(`${file} needs 32 or more printable characters`);
    return secret;
  } finally {
    closeSync(fd);
  }
}

export function readConfig(file: string): FrontConfig {
  const { dashboardOrigin, frontSecretFile, hubUrl, socketPath } =
    readFields(file);
  if (!isAbsolute(socketPath) || !isAbsolute(frontSecretFile))
    throw new FrontError("socketPath and frontSecretFile must be absolute");
  return {
    dashboardOrigin: origin("dashboardOrigin", dashboardOrigin, false),
    hubUrl: origin("hubUrl", hubUrl, true),
    secret: readSecret(frontSecretFile),
    socketPath,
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
  const left = lstatSync(path, { throwIfNoEntry: false });
  if (left && !left.isSocket())
    throw new FrontError(`${path} exists and is not a socket`);
  // A front that was killed leaves its socket behind.
  rmSync(path, { force: true });
  return path;
}
