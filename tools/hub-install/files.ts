// Scope: the hub's private files and directories. A secret is generated in
// memory, written beside its destination with its final owner and mode, synced
// and renamed whole; an existing file is kept only when its owner, mode and
// contents are valid. No secret value is passed to a command or printed.
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  chownSync,
  lstatSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { swallow } from "../../plugin/shared/errors.ts";
import { writeWhole } from "./commands.ts";
import type { Account } from "./accounts.ts";
import type { HubInstallLayout, HubInstallPaths } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface PrivateOwner {
  readonly uid: number;
  readonly gid: number;
}

function ownerOf(account: Account): PrivateOwner {
  return { uid: account.uid, gid: account.gid };
}

function directoryProblem(
  path: string,
  owner: PrivateOwner,
  mode: number,
): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined)
    throw new HubInstallError(`${path} must already be a directory`);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new HubInstallError(`${path} must be a directory, not a link`);
  if (stat.uid !== owner.uid || (stat.mode & 0o777) !== mode)
    throw new HubInstallError(
      `${path} must be ${owner.uid}'s directory (mode 0${mode.toString(8)})`,
    );
}

function ensureDirectory(
  path: string,
  owner: PrivateOwner | undefined,
  mode: number,
): void {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (existing === undefined) {
    mkdirSync(path, { recursive: true, mode });
    if (owner !== undefined) chownSync(path, owner.uid, owner.gid);
    chmodSync(path, mode);
    return;
  }
  if (owner === undefined) {
    if (!existing.isDirectory())
      throw new HubInstallError(`${path} must be a directory`);
    return;
  }
  directoryProblem(path, owner, mode);
}

export function ensurePrivateDirectories(
  layout: HubInstallLayout,
  paths: HubInstallPaths,
  hub: Account,
): void {
  ensureDirectory(layout.etcDir, undefined, 0o755);
  ensureDirectory(layout.systemdDir, undefined, 0o755);
  ensureDirectory(layout.tmpfilesDir, undefined, 0o755);
  ensureDirectory(dirname(layout.lockFile), undefined, 0o755);
  ensureDirectory(layout.hubHome, ownerOf(hub), 0o700);
  ensureDirectory(layout.runDir, ownerOf(hub), 0o700);
  void paths;
}

interface SecretSpec {
  readonly what: string;
  readonly path: string;
  readonly generate: () => string;
  readonly valid: (text: string) => boolean;
}

const SECRETS = (paths: HubInstallPaths): readonly SecretSpec[] => [
  {
    what: "hub signing key",
    path: paths.signingKey,
    generate: () =>
      generateKeyPairSync("ed25519").privateKey.export({
        format: "pem",
        type: "pkcs8",
      }),
    valid: (text) => {
      try {
        return createPrivateKey(text).asymmetricKeyType === "ed25519";
      } catch (error) {
        swallow(error, "the existing signing key is not an Ed25519 key");
        return false;
      }
    },
  },
  {
    what: "front secret",
    path: paths.frontSecret,
    generate: () => randomBytes(48).toString("base64url"),
    valid: (text) => /^[\x21-\x7e]{32,}$/.test(text.trim()),
  },
  {
    what: "placeholder webhook secret",
    path: paths.webhookSecret,
    generate: () => randomBytes(32).toString("hex"),
    valid: (text) => /^[A-Za-z0-9_-]{32,}$/.test(text.trim()),
  },
];

/** Whether an existing file is exactly a private secret of `owner`. */
export function secretFileProblem(
  path: string,
  owner: PrivateOwner,
  valid: (text: string) => boolean,
): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.nlink !== 1 ||
    stat.uid !== owner.uid ||
    (stat.mode & 0o777) !== 0o600
  )
    return `${path} must be a private regular file of user ${owner.uid} (mode 0600)`;
  if (!valid(readFileSync(path, "utf8")))
    return `${path} is not a valid secret; refusing to replace it`;
  return undefined;
}

export function ensureSecrets(paths: HubInstallPaths, hub: Account): void {
  const owner = ownerOf(hub);
  for (const spec of SECRETS(paths)) {
    const existing = lstatSync(spec.path, { throwIfNoEntry: false });
    if (existing !== undefined) {
      const problem = secretFileProblem(spec.path, owner, spec.valid);
      if (problem !== undefined)
        throw new HubInstallError(`The existing ${spec.what}: ${problem}`);
      continue;
    }
    const text = spec.generate();
    if (!spec.valid(text))
      throw new HubInstallError(`Generated an invalid ${spec.what}`);
    writeWhole(spec.path, text, {
      mode: 0o600,
      uid: owner.uid,
      gid: owner.gid,
    });
  }
}

export function secretSpecs(paths: HubInstallPaths): readonly SecretSpec[] {
  return SECRETS(paths);
}
