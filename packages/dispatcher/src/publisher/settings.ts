// Scope: what the owner of this host lets the publisher do, from one JSON file
// in the dispatcher's private directory. No agent and no hub can change it.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
  endsWithin,
  LAST_USE_MS,
  parseToken,
  type StoredToken,
} from "@jig/protocol/token-file";

import { type LinearSettings, linearSettings } from "./linear-settings.ts";
import {
  mergeSettings,
  type MergeSettings,
  SettingsProblem,
} from "./merge-settings.ts";

export { SettingsProblem };

export interface PublisherSettings {
  /** The only repositories this host publishes to, `owner/name` in lower case. */
  readonly repositories: readonly string[];
  /** For each owner of those repositories (lower case), the private file that
   * holds that owner's forge token and nothing else. No owner's token is ever
   * sent to another owner's repository. */
  readonly tokenFiles: Readonly<Record<string, string>>;
  readonly committer: { readonly name: string; readonly email: string };
  /** Those of them whose review threads a repair round may resolve once it has
   * replied. In every other one it only replies. */
  readonly resolveThreads: readonly string[];
  /** Wait for the owner's approval of changes to protected files. */
  readonly approval: boolean;
  /** Require approval before writing any follow-up, including unprotected merges. */
  readonly followupApproval?: boolean;
  readonly merge?: MergeSettings;
  readonly linear?: LinearSettings;
  /** The owner may give that approval in the dashboard. */
  readonly dashboardApproval?: boolean;
  /** Both addresses of one GitHub server, so that the repository it describes
   * is the one the push goes to. */
  readonly forge: { readonly api: string; readonly git: string };
}

const GITHUB = "https://github.com";
const FIELDS = [
  "repositories",
  "resolveThreads",
  "tokenFile",
  "tokenFiles",
  "committer",
  "approval",
  "dashboardApproval",
  "followupApproval",
  "server",
  "merge",
  "linear",
];
const SLUG = /^[a-z0-9-]{1,39}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/;
const PERSON = /^[^\p{Cc}<>]{1,128}$/u;

const ownerOf = (repo: string) => repo.slice(0, repo.indexOf("/"));

function fail(field: string): never {
  throw new SettingsProblem(`The publisher settings have an invalid ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(field);
}

const filePath = (value: unknown): value is string =>
  typeof value === "string" && isAbsolute(value);

/** One `tokenFile` serves the repositories of one owner. `tokenFiles` names a
 * file for each owner, and an owner without one is refused by name. */
function tokenFilesOf(
  { tokenFile, tokenFiles }: Record<string, unknown>,
  repositories: readonly string[],
): Readonly<Record<string, string>> {
  const owners = [...new Set(repositories.map(ownerOf))];
  if ((tokenFile === undefined) === (tokenFiles === undefined))
    return fail("tokenFile: name tokenFile or tokenFiles");
  if (tokenFile !== undefined) {
    if (!filePath(tokenFile)) return fail("tokenFile");
    if (owners.length !== 1)
      return fail("tokenFile: one file serves one owner, name tokenFiles");
    return { [owners[0] ?? ""]: tokenFile };
  }
  const files = record(tokenFiles, "tokenFiles");
  const missing = owners.find((owner) => !filePath(files[owner]));
  if (missing !== undefined) return fail(`tokenFiles: no file for ${missing}`);
  if (Object.keys(files).some((owner) => !owners.includes(owner)))
    return fail("tokenFiles: an owner without a repository");
  const paths = Object.values(files as Record<string, string>);
  if (new Set(paths.map((file) => resolve(file))).size !== paths.length)
    return fail("tokenFiles: two owners with one file");
  return files as Record<string, string>;
}

/** The server's two addresses. Plain HTTP never leaves this machine. */
function forgeOf(server: unknown): PublisherSettings["forge"] {
  const url = typeof server === "string" ? URL.parse(server) : null;
  if (!url || url.href !== `${url.origin}/`) return fail("server");
  const local =
    url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (!local && url.protocol !== "https:") return fail("server");
  const git = url.origin;
  return {
    git,
    api: git === GITHUB ? "https://api.github.com" : `${git}/api/v3`,
  };
}

function committerOf(value: unknown): PublisherSettings["committer"] {
  const { name, email } = record(value, "committer");
  if (
    typeof name !== "string" ||
    typeof email !== "string" ||
    !PERSON.test(name) ||
    !PERSON.test(email)
  )
    return fail("committer");
  return { name, email };
}

function approvalsOf(settings: Record<string, unknown>) {
  const { approval = true, followupApproval, dashboardApproval } = settings;
  if (typeof approval !== "boolean") return fail("approval");
  if (followupApproval !== undefined && typeof followupApproval !== "boolean")
    return fail("followupApproval");
  if (dashboardApproval !== undefined && typeof dashboardApproval !== "boolean")
    return fail("dashboardApproval");
  return {
    approval,
    ...(dashboardApproval === true ? { dashboardApproval } : {}),
    ...(followupApproval === true ? { followupApproval } : {}),
  };
}

export function parseSettings(text: string): PublisherSettings {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("format");
  }
  const settings = record(value, "format");
  const unknown = Object.keys(settings).find((name) => !FIELDS.includes(name));
  if (unknown !== undefined) return fail("field");
  const { repositories, resolveThreads = [], server = GITHUB } = settings;
  if (
    !Array.isArray(repositories) ||
    repositories.length === 0 ||
    !repositories.every((one) => typeof one === "string" && SLUG.test(one))
  )
    return fail("repositories");
  if (
    !Array.isArray(resolveThreads) ||
    !resolveThreads.every((one) => repositories.includes(one))
  )
    return fail("resolveThreads");
  const tokenFiles = tokenFilesOf(settings, repositories);
  const merge = mergeSettings(settings.merge);
  // One merge credential would answer for every owner.
  if (merge && Object.keys(tokenFiles).length !== 1)
    return fail("merge: dashboard merges serve the repositories of one owner");
  const linear = linearSettings(settings.linear, repositories);
  return {
    ...(merge ? { merge } : {}),
    ...(linear ? { linear } : {}),
    ...approvalsOf(settings),
    repositories,
    resolveThreads,
    tokenFiles,
    committer: committerOf(settings.committer),
    forge: forgeOf(server),
  };
}

/** A file of this account that no one else can read, as the token and the
 * settings must be. Returns contents plus canonical `(dev, ino)` identity. */
function readPrivateWithIdentity(path: string): {
  readonly text: string;
  readonly identity: string;
} {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new SettingsProblem("A private file of the publisher cannot be read");
  }
  try {
    const { mode, uid, dev, ino } = fstatSync(file);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.())
      throw new SettingsProblem(
        "Only its owner may have access to the publisher's private files: chmod 600 them",
      );
    return {
      text: readFileSync(file, "utf8"),
      identity: `${dev}:${ino}`,
    };
  } finally {
    closeSync(file);
  }
}

const readPrivate = (path: string): string =>
  readPrivateWithIdentity(path).text;

export function readSettings(path: string): PublisherSettings {
  const settings = parseSettings(readPrivate(path));
  const seenFiles = new Set<string>();
  const seenTokens = new Set<string>();
  for (const org of Object.values(settings.linear ?? {})) {
    const { text, identity } = readPrivateWithIdentity(org.tokenFile);
    const stored = parseToken(text);
    if (!stored)
      throw new SettingsProblem("The token file does not hold one forge token");
    if (seenFiles.has(identity) || seenTokens.has(stored.token))
      throw new SettingsProblem(
        "Each Linear organization must use its own distinct token file and credential",
      );
    seenFiles.add(identity);
    seenTokens.add(stored.token);
  }
  return settings;
}

/** The token as its file holds it now, also when it has ended. */
function storedToken(path: string): StoredToken {
  const stored = parseToken(readPrivate(path));
  if (!stored)
    throw new SettingsProblem("The token file does not hold one forge token");
  return stored;
}

/** Throws unless every owner has a token, and one of its own. A link or a copy
 * would give one owner's credential to another as well. */
export function checkTokens({ tokenFiles }: PublisherSettings): void {
  const tokens = Object.values(tokenFiles).map(
    (file) => storedToken(file).token,
  );
  if (new Set(tokens).size !== tokens.length)
    throw new SettingsProblem("Two owners have the same forge token");
}

/** The token, if it is good for `forMs` longer. */
export function readToken(path: string, forMs = 0): string {
  const stored = storedToken(path);
  if (endsWithin(stored, forMs))
    throw new SettingsProblem(
      `The forge token ends at ${stored.endsAt}, and nothing has renewed it`,
    );
  return stored.token;
}

/** The file of the token for a repository's owner. Only a listed repository
 * has one. */
export function tokenFileOf(settings: PublisherSettings, repo: string): string {
  const file = settings.tokenFiles[ownerOf(repo)];
  if (file === undefined || !settings.repositories.includes(repo))
    throw new SettingsProblem(
      `The publisher settings name no token for ${repo}`,
    );
  return file;
}

/** The token file of the one owner whose repositories dashboard merges
 * serve. */
export const onlyTokenFile = (settings: PublisherSettings): string =>
  Object.values(settings.tokenFiles)[0] ?? fail("tokenFiles");

/** How the publisher uses its token files. */
export const tokenUse = {
  /** The token while it has not ended, and a check that it lasts long enough
   * for a write to begin. */
  of: (path: string) =>
    Object.assign(() => readToken(path), {
      lasts: () => void readToken(path, LAST_USE_MS),
    }),
  /** The token of a repository's owner, its file found when first used. */
  for: (settings: PublisherSettings, repo: string) =>
    Object.assign(() => tokenUse.of(tokenFileOf(settings, repo))(), {
      lasts: () => tokenUse.of(tokenFileOf(settings, repo)).lasts(),
    }),
  /** A token is renewed at any moment, and its file costs no request. */
  pace: (error: unknown): "steady" | "growing" =>
    error instanceof SettingsProblem ? "steady" : "growing",
};
