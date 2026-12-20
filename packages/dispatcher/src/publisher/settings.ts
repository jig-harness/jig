// Scope: what the owner of this host lets the publisher do, from one JSON file
// in the dispatcher's private directory. No agent and no hub can change it.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { isAbsolute } from "node:path";

export interface PublisherSettings {
  /** The only repositories this host publishes to, `owner/name` in lower case. */
  readonly repositories: readonly string[];
  /** A private file that holds the forge token and nothing else. */
  readonly tokenFile: string;
  readonly committer: { readonly name: string; readonly email: string };
  /** Wait for the owner's approval of each pull request. On unless turned off. */
  readonly approval: boolean;
  readonly forge: { readonly api: string; readonly git: string };
}

export class SettingsProblem extends Error {
  override name = "SettingsProblem";
}

const GITHUB = { api: "https://api.github.com", git: "https://github.com" };
const FIELDS = ["repositories", "tokenFile", "committer", "approval", "forge"];
const SLUG = /^[a-z0-9-]{1,39}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/;
const PERSON = /^[^\p{Cc}<>]{1,128}$/u;

function fail(field: string): never {
  throw new SettingsProblem(`The publisher settings have an invalid ${field}`);
}

function record(value: unknown, field: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(field);
}

/** An address without a trailing slash. Plain HTTP never leaves this machine. */
function address(value: unknown, field: string, protocols: string[]): string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.username || url.password || url.search || url.hash)
    return fail(field);
  const local =
    url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  return local || protocols.includes(url.protocol)
    ? url.href.replace(/\/$/, "")
    : fail(field);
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
  const { repositories, tokenFile, approval = true } = settings;
  if (
    !Array.isArray(repositories) ||
    repositories.length === 0 ||
    !repositories.every((one) => typeof one === "string" && SLUG.test(one))
  )
    return fail("repositories");
  if (typeof tokenFile !== "string" || !isAbsolute(tokenFile))
    return fail("tokenFile");
  if (typeof approval !== "boolean") return fail("approval");
  const { name, email } = record(settings.committer, "committer");
  if (
    typeof name !== "string" ||
    typeof email !== "string" ||
    !PERSON.test(name) ||
    !PERSON.test(email)
  )
    return fail("committer");
  const forge = record(settings.forge ?? GITHUB, "forge");
  return {
    repositories,
    tokenFile,
    approval,
    committer: { name, email },
    forge: {
      api: address(forge.api, "forge.api", ["https:"]),
      git: address(forge.git, "forge.git", ["https:", "file:"]),
    },
  };
}

/** A file of this account that no one else can read, as the token and the
 * settings must be. */
function readPrivate(path: string): string {
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new SettingsProblem("A private file of the publisher cannot be read");
  }
  try {
    const { mode, uid } = fstatSync(file);
    if ((mode & 0o077) !== 0 || uid !== process.getuid?.())
      throw new SettingsProblem(
        "Only its owner may have access to the publisher's private files: chmod 600 them",
      );
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}

export const readSettings = (path: string): PublisherSettings =>
  parseSettings(readPrivate(path));

export function readToken(path: string): string {
  const token = readPrivate(path).trim();
  if (!/^[\x21-\x7e]{1,1024}$/.test(token))
    throw new SettingsProblem("The token file does not hold one forge token");
  return token;
}
