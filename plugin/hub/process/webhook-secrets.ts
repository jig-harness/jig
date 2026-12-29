/**
 * The webhook secrets, one file per source in the hub's own directory:
 * `~/.jig/hub/secrets/webhook-<source>`, the directory mode 0700 and the
 * file 0600, both the hub user's. One secret a line, at most two, the
 * newest last: while two are there, a delivery signed with either is
 * taken, so a rotation drops none.
 *
 * The hub reads the file again when it changes (its modification time,
 * size or inode), so a rotation takes effect without a restart; the core
 * sees only the secrets provider, never the file. A file or directory
 * another user can read is refused, as the settings file is.
 *
 * `jig hub rotate webhook <source>` adds a fresh secret beside the live
 * one (the first, when there is none) and prints it once, for the person
 * to paste into the App's or the application's webhook settings;
 * `--finish` drops the older one once the sender signs with the new.
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { errnoCode } from "../../shared/errors.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { WebhookSource } from "../core/webhook-operations.ts";
import { exposure, type Identity } from "./settings.ts";

/** The sources a secrets file is kept for. */
export const WEBHOOK_SOURCES: readonly WebhookSource[] = ["github", "linear"];
/** The most secrets live at once. */
const MOST_SECRETS = 2;
/** Random bytes in a fresh secret, written as hex. */
const SECRET_BYTES = 32;
/** The fewest characters a secret the sender made may have. */
const SHORTEST_GIVEN_SECRET = 32;

export type SecretsFailureCode =
  | "absent"
  | "unreadable"
  | "exposed"
  | "invalid";

/** The secrets file of `source` in `directory`. */
export function secretsPath(directory: string, source: WebhookSource): string {
  return join(directory, `webhook-${source}`);
}

type Stat = (
  path: string,
) => Pick<Stats, "mode" | "uid" | "mtimeMs" | "size" | "ino">;

const lstat: Stat = (path) => lstatSync(path);

/** The secrets file's own state, checked private: what a change of it changes. */
function fileState(
  path: string,
  identity: Pick<Identity, "uid">,
  stat: Stat,
): Outcome<string, SecretsFailureCode> {
  const found = attempt("unreadable", `cannot read ${path}`, () => stat(path));
  if (!found.ok)
    return errnoCode(found.failure.cause) === "ENOENT"
      ? failed("absent", `no webhook secret at ${path}`)
      : found;
  const exposed = exposure(found.value, identity, 0o600);
  if (exposed !== null)
    return failed("exposed", `the secrets file ${path}: ${exposed}`);
  const { mtimeMs, size, ino } = found.value;
  return ok(`${mtimeMs}:${size}:${ino}`);
}

/** The directory of the secrets, checked the hub user's alone. */
function directoryPrivate(
  directory: string,
  identity: Pick<Identity, "uid">,
  stat: Stat,
): Outcome<null, SecretsFailureCode> {
  const found = attempt("unreadable", `cannot read ${directory}`, () =>
    stat(directory),
  );
  if (!found.ok)
    return errnoCode(found.failure.cause) === "ENOENT"
      ? failed("absent", `no secrets directory ${directory}`)
      : found;
  const exposed = exposure(found.value, identity, 0o700);
  return exposed === null
    ? ok(null)
    : failed("exposed", `the secrets directory ${directory}: ${exposed}`);
}

/** The secrets a file's text holds, one a line, oldest first. */
function parseSecrets(
  path: string,
  text: string,
): Outcome<string[], "invalid"> {
  const secrets = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (secrets.length === 0 || secrets.length > MOST_SECRETS)
    return failed(
      "invalid",
      `${path} holds ${secrets.length} secrets; it holds one, or two while one replaces the other`,
    );
  return ok(secrets);
}

/** Reads `source`'s secrets, oldest first, refusing a file or directory another user can read. */
export function readSecrets(
  directory: string,
  source: WebhookSource,
  identity: Pick<Identity, "uid">,
  stat: Stat = lstat,
): Outcome<string[], SecretsFailureCode> {
  const kept = directoryPrivate(directory, identity, stat);
  if (!kept.ok) return kept;
  const path = secretsPath(directory, source);
  const state = fileState(path, identity, stat);
  if (!state.ok) return state;
  const text = attempt("unreadable", `cannot read ${path}`, () =>
    readFileSync(path, "utf8"),
  );
  return text.ok ? parseSecrets(path, text.value) : text;
}

/**
 * The secrets provider the core's intake reads: each source's secrets,
 * read again only when its file changed since the last read.
 */
export function secretsProvider(
  directory: string,
  identity: Pick<Identity, "uid">,
  stat: Stat = lstat,
): (source: WebhookSource) => Outcome<readonly string[], SecretsFailureCode> {
  const held = new Map<WebhookSource, { state: string; secrets: string[] }>();
  return (source) => {
    const kept = directoryPrivate(directory, identity, stat);
    if (!kept.ok) return kept;
    const state = fileState(secretsPath(directory, source), identity, stat);
    if (!state.ok) return state;
    const last = held.get(source);
    if (last !== undefined && last.state === state.value)
      return ok(last.secrets);
    const read = readSecrets(directory, source, identity, stat);
    if (read.ok) held.set(source, { state: state.value, secrets: read.value });
    return read;
  };
}

/** Writes `secrets` to `source`'s file whole: a new file renamed over the old. */
function writeSecrets(
  directory: string,
  source: WebhookSource,
  secrets: readonly string[],
): Outcome<void, "unreadable"> {
  const path = secretsPath(directory, source);
  const next = `${path}.next`;
  return attempt("unreadable", `cannot write ${path}`, () => {
    writeFileSync(next, `${secrets.join("\n")}\n`, { mode: 0o600 });
    chmodSync(next, 0o600);
    renameSync(next, path);
  });
}

export type RotateFailureCode =
  | "refused"
  | "unreadable"
  | "exposed"
  | "invalid";

/** What a rotation did, for the person: the fresh secret to paste, when one was made. */
export interface Rotated {
  readonly secret: string | null;
  readonly live: number;
}

/** Why `given`, a secret the sender made, cannot be taken; null when it can. */
function givenSecretFault(given: string): string | null {
  if (given === "") return "the secret read from standard input is empty";
  if (/\s/.test(given))
    return "the secret read from standard input holds whitespace";
  return given.length < SHORTEST_GIVEN_SECRET
    ? `the secret read from standard input is ${given.length} characters; a webhook secret is at least ${SHORTEST_GIVEN_SECRET}`
    : null;
}

/** What a rotation does: add a fresh secret, add one the sender made, or drop the older. */
export type Rotation =
  | { readonly kind: "fresh" }
  | { readonly kind: "given"; readonly secret: string }
  | { readonly kind: "finish" };

/** The secrets live in `source`'s file, none when it is absent; the directory made first. */
function liveSecrets(
  directory: string,
  source: WebhookSource,
  identity: Pick<Identity, "uid">,
): Outcome<string[], RotateFailureCode> {
  const made = attempt("unreadable", `cannot make ${directory}`, () =>
    mkdirSync(directory, { recursive: true, mode: 0o700 }),
  );
  if (!made.ok) return made;
  const current = readSecrets(directory, source, identity);
  if (current.ok) return current;
  const { code, reason, cause } = current.failure;
  return code === "absent" ? ok([]) : failed(code, reason, cause);
}

/** Drops the older of two live secrets. */
function finishRotation(
  directory: string,
  source: WebhookSource,
  live: readonly string[],
): Outcome<Rotated, RotateFailureCode> {
  if (live.length < MOST_SECRETS)
    return failed(
      "refused",
      `${source} has ${live.length} webhook secret live; --finish drops the older of two`,
    );
  const written = writeSecrets(directory, source, live.slice(-1));
  return written.ok ? ok({ secret: null, live: 1 }) : written;
}

/** Adds `given`, or a fresh secret, beside the live ones; refuses a third, and one already live. */
function addSecret(
  directory: string,
  source: WebhookSource,
  live: readonly string[],
  given: string | null,
): Outcome<Rotated, RotateFailureCode> {
  if (live.length >= MOST_SECRETS)
    return failed(
      "refused",
      `${source} has two webhook secrets live already; once the sender signs with the newer, run jig hub rotate webhook ${source} --finish`,
    );
  if (given !== null && live.includes(given))
    return failed(
      "refused",
      `${source} already holds that webhook secret live`,
    );
  const secret = given ?? randomBytes(SECRET_BYTES).toString("hex");
  const written = writeSecrets(directory, source, [...live, secret]);
  return written.ok ? ok({ secret, live: live.length + 1 }) : written;
}

/**
 * Adds a secret beside the live one (a fresh one, or one the sender made,
 * trimmed), or with `finish` drops the older; refuses a third secret, a
 * finish with only one live, and a given secret that is empty, holds
 * whitespace or is shorter than `SHORTEST_GIVEN_SECRET`.
 */
export function rotateWebhookSecret(
  directory: string,
  source: WebhookSource,
  rotation: Rotation,
  identity: Pick<Identity, "uid">,
): Outcome<Rotated, RotateFailureCode> {
  const given = rotation.kind === "given" ? rotation.secret.trim() : null;
  const fault = given === null ? null : givenSecretFault(given);
  if (fault !== null) return failed("refused", fault);
  const live = liveSecrets(directory, source, identity);
  if (!live.ok) return live;
  return rotation.kind === "finish"
    ? finishRotation(directory, source, live.value)
    : addSecret(directory, source, live.value, given);
}
