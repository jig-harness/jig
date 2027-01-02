// Scope: the Bun that the install script brought to a machine without one:
// `bun/<version>/bun` in the Jig home, which the `jig` command runs, and a
// link beside that command, since the plugin's hooks start `bun` by its name.
// `jig uninstall` removes both, and never a Bun that somebody else put there.
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { commandPath, TESTED_BUN } from "../path-command.ts";
import { removeEmpty } from "../switch/remove.ts";

const bunFolder = (home: string): string => join(home, "bun");
export const bunLink = (): string => join(dirname(commandPath()), "bun");

const isThere = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Whether the link of `bunLink` leads to a Bun in `home`. */
function isOurLink(home: string): boolean {
  const link = bunLink();
  return (
    lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    readlinkSync(link).startsWith(`${bunFolder(home)}${sep}`)
  );
}

/** Whether the link would be made: nobody has a `bun` by that name, and nothing stands in its place. */
export const wantsLink = (): boolean =>
  Bun.which("bun") === null && !isThere(bunLink());

/** Puts the Bun at `brought` into `home`, and gives its path. */
export function keepBun(
  home: string,
  brought: string,
  withLink: boolean,
): string {
  const folder = join(bunFolder(home), TESTED_BUN);
  const path = join(folder, "bun");
  mkdirSync(folder, { recursive: true, mode: 0o755 });
  // Under another name first, so a half copied Bun is never the one that runs.
  const half = `${path}.new`;
  copyFileSync(brought, half);
  renameSync(half, path);
  if (withLink) {
    mkdirSync(dirname(bunLink()), { recursive: true });
    symlinkSync(path, bunLink());
  }
  return path;
}

/** Removes the Bun of `home` and its link, or says what would go. */
export function removeBun(home: string, confirm: boolean): string {
  const folder = bunFolder(home);
  const ours = isThere(join(folder, TESTED_BUN)) || isOurLink(home);
  if (!ours) return "Bun: no install brought one";
  const isLinked = isOurLink(home);
  if (confirm) {
    if (isLinked) rmSync(bunLink(), { force: true });
    rmSync(join(folder, TESTED_BUN), { recursive: true, force: true });
    removeEmpty(folder);
  }
  return `Bun: ${folder}${isLinked ? ` and ${bunLink()}` : ""} ${confirm ? "removed" : "would be removed"}`;
}
