/** Whether a path belongs to the repository, where a pull request can edit it, or to the host. */
import { readlinkSync, realpathSync } from "node:fs";
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  sep,
} from "node:path";
import { swallow } from "./errors.ts";

/** As many links as a system follows before it calls them a circle. */
export const MOST_LINKS = 40;

function linkTarget(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch (err) {
    swallow(err, "the path is no link, or is not on disk");
    return null;
  }
}

/** Whether two folders are one, however the system lets each be written. */
function sameFolder(one: string, other: string): boolean {
  try {
    return (
      relative(realpathSync.native(one), realpathSync.native(other)) === ""
    );
  } catch (err) {
    swallow(err, "a folder that is not on disk is not the repository's");
    return false;
  }
}

/**
 * `path` (absolute) as git names it below `top`, or `null` when it lies
 * outside. A link is followed only on the way into the repository: the host
 * made that one. What lies below `top` is named as written, because a pull
 * request decides where the links in there lead.
 */
export function insideTop(top: string, path: string): string | null {
  let { root: at } = parse(path);
  const rest = normalize(path).slice(at.length).split(sep).filter(Boolean);
  let links = 0;
  while (rest.length > 0) {
    if (sameFolder(at, top)) return rest.join("/");
    const name = rest.shift() as string;
    const next = name === ".." ? dirname(at) : join(at, name);
    const target = name === ".." ? null : linkTarget(next);
    if (target === null) {
      at = next;
      continue;
    }
    if (++links > MOST_LINKS) return null;
    if (isAbsolute(target)) at = parse(target).root;
    rest.unshift(
      ...normalize(target)
        .slice(isAbsolute(target) ? at.length : 0)
        .split(sep)
        .filter((part) => part !== "" && part !== "."),
    );
  }
  return null;
}
