// Scope: a public key as an install is given it: the text a record holds, or
// a file like a release's own `release.pub`.
import { resolve } from "node:path";
import { readRegularSync } from "../bounded.ts";
import type { KeySource } from "../install-args.ts";
import { RELEASE_TEXT_MAX, type TrustedKey, trustedKey } from "../manifest.ts";
import { incompatible, type Outcome } from "../refusal.ts";

export function readKey(source: KeySource, what: string): Outcome<TrustedKey> {
  if ("text" in source) return trustedKey(source.text);
  const file = readRegularSync(
    resolve(source.file),
    what,
    RELEASE_TEXT_MAX,
    true,
  );
  return file.ok
    ? trustedKey(file.bytes.toString("utf8"))
    : incompatible(file.problem);
}
