/**
 * The page with the one command that installs `jig`. It is not built while
 * `IS_PUBLISHED` is false: until the first release is published the command's
 * address answers nothing. Both keys come from the one file that holds them,
 * and a page that would show a command without them fails the build.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pairIn } from "../../../packages/harness/src/trust/release-keys.ts";
import { repoRoot } from "./site.ts";

/** Turned on with the first publication, never before. */
export const IS_PUBLISHED: boolean = false;

export const INSTALL_ADDRESS =
  "https://raw.githubusercontent.com/jig-harness/jig/stable/release/install.sh";
export const INSTALL_COMMAND = `curl -fsSL ${INSTALL_ADDRESS} | bash`;

interface ReleaseKeys {
  readonly main: string;
  readonly spare: string;
}

class MissingKeysError extends Error {}

/** The keys in `text` when `jig` itself would trust them, or an error while either place holds none. */
export function keysFrom(text: string): ReleaseKeys {
  const written: unknown = JSON.parse(text);
  const { main, spare } = Object(written);
  if (!pairIn({ main: String(main), spare: String(spare) }).ok)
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
