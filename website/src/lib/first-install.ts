/**
 * The page with the one command that installs `jig`. It is not built while
 * `IS_PUBLISHED` is false: until the first release is published the command's
 * address answers nothing. Both keys come from the one file that holds them,
 * and a page that would show a command without them fails the build.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot } from "./site.ts";

/** Turned on with the first publication, never before. */
export const IS_PUBLISHED: boolean = false;

export const INSTALL_ADDRESS =
  "https://raw.githubusercontent.com/jig-harness/jig/stable/release/install.sh";
export const INSTALL_COMMAND = `curl -fsSL ${INSTALL_ADDRESS} | bash`;

/** A public key as the file holds it: the base64 of 44 bytes. */
const KEY = /^[A-Za-z0-9+/]{59}=$/;

interface ReleaseKeys {
  readonly main: string;
  readonly spare: string;
}

class MissingKeysError extends Error {}

const isKey = (value: unknown): value is string =>
  typeof value === "string" && KEY.test(value);

/** The keys in `text`, or an error while either place holds none. */
export function keysFrom(text: string): ReleaseKeys {
  const written: unknown = JSON.parse(text);
  const { main, spare } = Object(written);
  if (!isKey(main) || !isKey(spare) || main === spare)
    throw new MissingKeysError(
      "packages/harness/release-keys.json does not hold both public keys, so the install page cannot be published",
    );
  return { main, spare };
}

export const releaseKeys = (): ReleaseKeys =>
  keysFrom(
    readFileSync(join(repoRoot, "packages/harness/release-keys.json"), "utf8"),
  );

/** The addresses below /adopt/ that the page is built at: one, or none. */
export const installPaths = (isPublished: boolean) =>
  isPublished ? [{ params: { command: "install" } }] : [];
