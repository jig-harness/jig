// Scope: the Bun that the install script brought to a machine without one:
// `bun/<version>/bun` in the Jig home, which the `jig` command runs, and a
// link beside that command, since the plugin's hooks start `bun` by its name.
// `jig uninstall` removes both, and never a Bun that somebody else put there.
import { randomUUID } from "node:crypto";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { digestOf } from "../digest.ts";
import { commandPath, TESTED_BUN } from "../path-command.ts";
import { type Refusal, refuse } from "../refusal.ts";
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

const bunPath = (home: string): string =>
  join(bunFolder(home), TESTED_BUN, "bun");

/** Why the Bun at `brought` cannot go into `home`: something else stands in its place. */
export function bunPlaceProblem(
  home: string,
  brought: string,
): Refusal | undefined {
  const path = bunPath(home);
  if (!isThere(path)) return undefined;
  return lstatSync(path).isFile() &&
    digestOf(readFileSync(path)) === digestOf(readFileSync(brought))
    ? undefined
    : refuse(
        "invalid-request",
        `${path} is there already and is not the Bun that this script brings, so it stays; move it aside, then install again`,
      );
}

/** Puts the Bun at `brought` into `home`, unless the same one is there, and gives its path and the way to take back what this made. */
export function keepBun(
  home: string,
  brought: string,
  withLink: boolean,
): { readonly path: string; readonly takeBack: () => void } {
  const path = bunPath(home);
  const wasThere = isThere(path);
  if (!wasThere) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    // Under another name first, so a half copied Bun is never the one that runs.
    const half = `${path}.${randomUUID()}.new`;
    copyFileSync(brought, half, constants.COPYFILE_EXCL);
    renameSync(half, path);
  }
  if (withLink) {
    mkdirSync(dirname(bunLink()), { recursive: true });
    symlinkSync(path, bunLink());
  }
  return {
    path,
    takeBack() {
      if (withLink) rmSync(bunLink(), { force: true });
      if (wasThere) return;
      rmSync(path, { force: true });
      removeEmpty(dirname(path));
      removeEmpty(bunFolder(home));
    },
  };
}

/** What `jig` writes in the folder of a version: the Bun, and a copy of it that was cut off. */
const OURS = /^bun(?:\.[\w-]+\.new)?$/;

/** Removes the Bun of `home` and its link, or says what would go. */
export function removeBun(home: string, confirm: boolean): string {
  const folder = bunFolder(home);
  const version = join(folder, TESTED_BUN);
  const isLinked = isOurLink(home);
  if (!isThere(version) && !isLinked) return "Bun: no install brought one";
  if (confirm) {
    if (isLinked) rmSync(bunLink(), { force: true });
    for (const name of isThere(version) ? readdirSync(version) : [])
      if (OURS.test(name)) rmSync(join(version, name), { force: true });
    removeEmpty(version);
    removeEmpty(folder);
  }
  return `Bun: ${folder}${isLinked ? ` and ${bunLink()}` : ""} ${confirm ? "removed" : "would be removed"}`;
}
