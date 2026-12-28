// Scope: what may be kept of the texts of a failed run. A text is cleaned
// whole, before anything is cut from it, and one that may still hold a secret
// afterwards is not kept at all.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { maskCredentials } from "../../../../plugin/shared/credentials.ts";
import { redact } from "../../../../plugin/shared/redact.ts";
import { hasRawOAuthSecret } from "../antigravity-adapter.ts";
import type { Runner } from "./config.ts";
import { maskedLog } from "./round-log.ts";
import { isCodexRunner, signInFile } from "./runners.ts";

const MASK = "***";
/** A shorter value would mask ordinary words. */
const SHORTEST = 8;
/** So much of a credential in a row gives a part of it away. */
const WINDOW = 16;
/** A sign-in file says when it was renewed, and logs name the same minute. */
const TIME = /^\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)?$/;

type Env = Readonly<Record<string, string>>;

/** Variables that name the host's private files: where they are is no secret
 * (loop.ts, quotas.ts). */
const PATH_LISTS = new Set([
  "JIG_MERGE_PRIVATE_PATHS",
  "JIG_QUOTA_PRIVATE_PATHS",
]);
/** A line of an environment file: its name, and then its value. */
const VARIABLE = /^([A-Z][A-Z0-9_]*)=(.*)$/;
/** A value that is empty or begins with `=`: the line may be a key that ends
 * in its padding, as the harness reads a key file. */
const PADDING = /^(?:=|$)/;
/** A part of an address made of words alone, such as `anthropic-proxy`. A
 * longer run of letters may be a key. */
const WORDS = /^[a-z]{1,15}(?:[-_.][a-z]{1,15})*$/;
/** What of an address as written stands before its path. */
const ORIGIN = /^[^/]*\/\/[^/?#]*/;

/** A part of an address as written, and decoded. */
function decodedOf(part: string): string[] {
  try {
    return [part, decodeURIComponent(part)];
  } catch {
    return [part];
  }
}

/** What of a proxy's address could be a key: its login, query and fragment,
 * each value of its query, and each part of its path but words and the
 * shortest. Its host is none. */
function addressParts(value: string): string[] {
  if (!URL.canParse(value)) return [value];
  const url = new URL(value);
  const { username, password, search, hash } = url;
  const query = search
    .slice(1)
    .split("&")
    .flatMap((pair) => {
      const [name = "", ...rest] = pair.split("=");
      const given = rest.join("=");
      const parts = [given, given.replaceAll("+", " ")].flatMap(decodedOf);
      return WORDS.test(name) ? parts : [...parts, ...decodedOf(name)];
    });
  // As written too: reading an address drops the part before a `..`.
  const written = value.replace(ORIGIN, "").replace(/[?#].*$/, "");
  const path = `${url.pathname}/${written}`.split("/").flatMap(decodedOf);
  return [
    ...[username, password, search.slice(1), hash.slice(1)].flatMap(decodedOf),
    ...query,
    ...path.filter((part) => !WORDS.test(part)),
  ];
}

/** The secret of a variable: its value, without its name. */
const secretsOf = (name: string, value: string) =>
  name.endsWith("_BASE_URL") ? addressParts(value) : [value];

/** The texts in a sign-in file: the values of its JSON, or of its lines. */
function valuesIn(text: string): string[] {
  const found: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string" && !TIME.test(value)) found.push(value);
    else if (typeof value === "object" && value !== null)
      Object.values(value).forEach(collect);
  };
  try {
    collect(JSON.parse(text));
  } catch {
    for (const line of text.split("\n")) {
      const [, name, value] = VARIABLE.exec(line.trim()) ?? [];
      if (name === undefined || value === undefined) found.push(line);
      else
        found.push(
          ...secretsOf(name, value),
          ...(PADDING.test(value) ? [line] : []),
        );
    }
  }
  return found;
}

/** Every value that a run was given as a credential, or undefined when one
 * cannot be read: then no text of the run can be checked for it. */
export function credentialsOf(
  runner: Runner,
  signIn: Env,
): readonly string[] | undefined {
  const given = Object.entries(signIn).flatMap(([name, value]) =>
    PATH_LISTS.has(name) || isAbsolute(value) ? [] : secretsOf(name, value),
  );
  // Codex finds its own sign-in there when the host names none.
  const file =
    signInFile(runner, signIn) ??
    (isCodexRunner(runner.kind)
      ? join(homedir(), ".codex", "auth.json")
      : undefined);
  try {
    if (file) given.push(...valuesIn(readFileSync(file, "utf8")));
  } catch (error) {
    if (error instanceof Error && "code" in error) return undefined;
    throw error;
  }
  return [
    ...new Set(
      given
        .flatMap((value) => [value, ...value.split("\n")])
        .map((value) => value.trim())
        .filter((value) => value.length >= SHORTEST),
    ),
  ].sort((left, right) => right.length - left.length);
}

/** The value as other programs may print it. Base64 depends on where in the
 * encoded text the value starts, and its first and last signs on its
 * neighbours. */
function formsOf(value: string): string[] {
  const bytes = Buffer.from(value);
  const base64 = [0, 1, 2].map((before) =>
    Buffer.concat([Buffer.alloc(before), bytes])
      .toString("base64")
      .replace(/=+$/, "")
      .slice(before ? 4 : 0, -2),
  );
  const hex = bytes.toString("hex");
  const url = encodeURIComponent(value);
  return [
    value,
    url,
    url.replace(/%[0-9A-F]{2}/g, (sign) => sign.toLowerCase()),
    hex,
    hex.toUpperCase(),
    ...base64,
    ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
  ].map((form) => form.replace(/\s+/g, ""));
}

/** Letters and digits alone: what stands between the pieces of a value that a
 * program cut up, quoted or numbered is left out. */
const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");
/** A number at the start of a line, as an editor or a listing prints it. */
const NUMBERED = /^[ \t]*\d+(?:[ \t]*[|:\u2502]|[ \t])/gm;

/** The texts compared with a value: as written, and without what may stand
 * between its pieces. */
const readingsOf = (text: string) => [
  text.replace(/\s+/g, ""),
  lettersOf(text),
  lettersOf(text.replace(NUMBERED, "")),
];

/** Whether a text still holds a part of a value, also one broken over lines. */
function leakOf(values: readonly string[]) {
  const windows = new Set<string>();
  const short = new Set<string>();
  for (const form of values.flatMap(formsOf))
    for (const each of [form, lettersOf(form)]) {
      if (each.length < SHORTEST) continue;
      if (each.length < WINDOW) short.add(each);
      for (let at = 0; at + WINDOW <= each.length; at += 1)
        windows.add(each.slice(at, at + WINDOW));
    }
  if (windows.size === 0 && short.size === 0) return () => false;
  return (text: string): boolean =>
    readingsOf(text).some((packed) => {
      for (const form of short) if (packed.includes(form)) return true;
      for (let at = 0; at + WINDOW <= packed.length; at += 1)
        if (windows.has(packed.slice(at, at + WINDOW))) return true;
      return false;
    });
}

/** Cleans a text, or returns undefined for one that must not be kept. */
export type Cleaner = (text: string) => string | undefined;

export function cleanerFor(credentials: readonly string[]): Cleaner {
  const leaks = leakOf(credentials);
  return (text) => {
    const plain = Bun.stripANSI(text).replace(/\r\n?/g, "\n");
    let masked = plain;
    for (const value of credentials) masked = masked.replaceAll(value, MASK);
    masked = redact(maskCredentials(maskedLog(masked), MASK)).toWellFormed();
    const isUnclean =
      masked.includes("\0") ||
      /-----(?:BEGIN|END) [A-Z ]{0,40}PRIVATE KEY-----/.test(plain) ||
      hasRawOAuthSecret(masked) ||
      leaks(masked);
    return isUnclean ? undefined : masked;
  };
}
