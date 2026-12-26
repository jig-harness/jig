// Scope: where the Jira sign-ins of this machine lie. No setting names a path:
// each sign-in has one folder, named after its site and its app, below one
// parent. Nobody but root and the account that renews can change the way there.
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { RenewalProblem } from "./credential-files.ts";

export const SIGN_INS = "/var/lib/jig-jira";

const OTHERS_WRITE = 0o022;
/** In such a directory only the owner of an entry moves it. */
const STICKY = 0o1000;

export const signInFolder = (cloudId: string, app: string): string =>
  join(SIGN_INS, `${cloudId}-${app}`);

/** Refuse a folder that is a link, or that somebody else could exchange. */
export function assertFixed(folder: string): void {
  for (let at = folder; ; at = dirname(at)) {
    const stat = lstatSync(at, { throwIfNoEntry: false });
    const isShared =
      stat !== undefined &&
      (stat.mode & OTHERS_WRITE) !== 0 &&
      (at.length >= SIGN_INS.length || (stat.mode & STICKY) === 0);
    if (
      !stat?.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.geteuid?.()) ||
      isShared
    )
      throw new RenewalProblem(
        `${at} must be a directory of root, no link, and writable by no other account`,
      );
    if (at === dirname(at)) return;
  }
}
