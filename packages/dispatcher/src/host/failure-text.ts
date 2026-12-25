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
    for (const line of text.split("\n"))
      found.push(line, line.replace(/^[A-Z][A-Z0-9_]*=/, ""));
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
    name.endsWith("_BASE_URL") || isAbsolute(value) ? [] : [value],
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
  return [
    value,
    encodeURIComponent(value),
    bytes.toString("hex"),
    ...base64,
    ...base64.map((text) => text.replaceAll("+", "-").replaceAll("/", "_")),
  ].map((form) => form.replace(/\s+/g, ""));
}

/** Whether a text still holds a part of a value, also one broken over lines. */
function leakOf(values: readonly string[]) {
  const windows = new Set<string>();
  const short: string[] = [];
  for (const form of values.flatMap(formsOf)) {
    if (form.length < WINDOW) short.push(form);
    for (let at = 0; at + WINDOW <= form.length; at += 1)
      windows.add(form.slice(at, at + WINDOW));
  }
  return (text: string): boolean => {
    const packed = text.replace(/\s+/g, "");
    if (short.some((form) => form.length >= SHORTEST && packed.includes(form)))
      return true;
    if (windows.size === 0) return false;
    for (let at = 0; at + WINDOW <= packed.length; at += 1)
      if (windows.has(packed.slice(at, at + WINDOW))) return true;
    return false;
  };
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
      /-----(?:BEGIN|END) [A-Z ]{0,40}PRIVATE KEY-----/.test(masked) ||
      hasRawOAuthSecret(masked) ||
      leaks(masked);
    return isUnclean ? undefined : masked;
  };
}
