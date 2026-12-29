// Scope: turning on sign-in with the company's identity provider. The person
// installing names a file with the hub's `oidc` settings, whose
// `clientSecretFile` is a private file of theirs. The settings are checked as
// the hub itself reads them before anything changes, and the secret is copied
// to a file only the hub's account can read. It is never printed.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../lib/record.ts";
import {
  clientSecret,
  readOidc,
} from "../../packages/hub/src/program/oidc-config.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { writeWhole } from "./commands.ts";
import {
  checkFrontConfig,
  checkHubConfig,
  frontConfigDocument,
  hubConfigDocument,
  type InstallDigests,
  type ListenerPorts,
  readJson,
  turnedOn,
  writeConfigFile,
} from "./config.ts";
import type { PrivateOwner } from "./files.ts";
import type { HubInstallPaths } from "./layout.ts";
import { HubInstallError } from "./staging.ts";

export interface CompanySignIn {
  /** The hub's `oidc` settings, naming the hub's own copy of the secret. */
  readonly settings: Readonly<Record<string, unknown>>;
  readonly secret: string;
}

export function readSecret(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    swallow(error, "the client secret file cannot be opened");
    throw new HubInstallError(`The client secret cannot be read: ${path}`);
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4_096)
      throw new HubInstallError(
        `${path} must be a private regular file (mode 0600)`,
      );
    return clientSecret(readFileSync(fd, "utf8"));
  } finally {
    closeSync(fd);
  }
}

/** Read and check the settings a person wrote, for this installation. */
export function readCompanySignIn(
  file: string,
  paths: HubInstallPaths,
  dashboardOrigin: string,
): CompanySignIn {
  if (!isAbsolute(file))
    throw new HubInstallError("The oidc file must be an absolute path");
  const written = readJson(file);
  if (written === undefined)
    throw new HubInstallError(`There is no oidc file at ${file}`);
  try {
    readOidc(written, { authMode: "both", dashboardOrigin });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new HubInstallError(`${file}: ${error.message}`);
  }
  if (!isRecord(written) || typeof written.clientSecretFile !== "string")
    throw new HubInstallError(`${file} names no clientSecretFile`);
  return {
    settings: { ...written, clientSecretFile: paths.oidcClientSecret },
    secret: readSecret(written.clientSecretFile),
  };
}

/** The `oidc` settings the hub has already. Naming other ones is refused:
 * later changes, such as another group, are made in the hub's own file. */
function keptSettings(
  existingHub: unknown,
  wanted: CompanySignIn | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const kept = isRecord(existingHub) ? existingHub.oidc : undefined;
  if (!isRecord(kept)) return undefined;
  if (wanted && !isDeepStrictEqual(kept, wanted.settings))
    throw new HubInstallError(
      "The hub has other oidc settings already: change them in its hub.json",
    );
  return kept;
}

export interface SettingsInput {
  readonly paths: HubInstallPaths;
  readonly installed: string;
  readonly digests: InstallDigests;
  readonly ports: ListenerPorts;
  readonly dashboardOrigin: string;
  /** The settings to turn company sign-in on with, if the person named any. */
  readonly signIn?: CompanySignIn | undefined;
  /** The hub's account, which owns the client secret. */
  readonly hub: PrivateOwner;
  /** The owner of the two settings files. */
  readonly uid: number;
}

/** Write the hub's and the front's settings, or keep matching ones. Both are
 * checked before either is written, and the secret comes before the settings
 * that name it. A hub that has company sign-in keeps it, and its front gets it
 * when an earlier run stopped between the two. Returns whether running
 * programs must read their settings again. */
export function settleSettings(input: SettingsInput): boolean {
  const { paths, dashboardOrigin, signIn, uid } = input;
  const existingHub = readJson(paths.hubConfig);
  const existingFront = readJson(paths.frontConfig);
  const oidc = keptSettings(existingHub, signIn) ?? signIn?.settings;
  const front = frontConfigDocument({
    paths,
    dashboardOrigin,
    companySignIn: oidc !== undefined,
  });
  const hub = hubConfigDocument({ ...input, oidc });
  const nextHub =
    turnedOn(existingHub, hubConfigDocument(input), hub) ?? existingHub;
  const nextFront =
    turnedOn(
      existingFront,
      frontConfigDocument({ paths, dashboardOrigin }),
      front,
    ) ?? existingFront;
  if (nextHub !== undefined) checkHubConfig(nextHub, hub);
  if (nextFront !== undefined) checkFrontConfig(nextFront, front);

  if (signIn)
    writeWhole(paths.oidcClientSecret, `${signIn.secret}\n`, {
      mode: 0o600,
      uid: input.hub.uid,
      gid: input.hub.gid,
    });
  if (existingHub === undefined || nextHub !== existingHub)
    writeConfigFile(paths.hubConfig, nextHub ?? hub, uid);
  if (existingFront === undefined || nextFront !== existingFront)
    writeConfigFile(paths.frontConfig, nextFront ?? front, uid);
  // A run that stopped after writing leaves nothing to write the next time, so
  // naming the settings again always has them read again.
  return (
    signIn !== undefined ||
    nextHub !== existingHub ||
    nextFront !== existingFront
  );
}
