/** Whether a path belongs to the repository, where a pull request can edit it, or to the host. */
import { readlinkSync, realpathSync } from "node:fs";
import { join, normalize, parse, relative, sep } from "node:path";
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

/** A real folder on the way to a path, the parts still ahead of it, and whether the next one is a link. */
export interface Step {
  at: string;
  ahead: string[];
  link: boolean;
}

/**
 * Every real folder on the way to `path` (absolute), from the file system's
 * root on. Links on the way are followed; a circle of links ends the way.
 */
export function* wayTo(path: string): Generator<Step> {
  let { root: at } = parse(path);
  let ahead = normalize(path).slice(at.length).split(sep).filter(Boolean);
  for (let links = 0; links <= MOST_LINKS; ) {
    const [name = "", ...rest] = ahead;
    const next = join(at, name);
    const target = name === "" || name === ".." ? null : linkTarget(next);
    yield { at, ahead, link: target !== null };
    if (name === "") return;
    ahead = rest;
    if (target === null) {
      at = next;
      continue;
    }
    links++;
    const { root } = parse(target);
    if (root !== "") at = root;
    const parts = normalize(target).slice(root.length).split(sep);
    ahead.unshift(...parts.filter((part) => part !== "" && part !== "."));
  }
}

/** `folder` as the system itself writes it, or `null` when it is not on disk. */
export function realFolder(folder: string): string | null {
  try {
    return realpathSync.native(folder);
  } catch (err) {
    swallow(err, "a folder that is not on disk is not the repository's");
    return null;
  }
}

/** Whether two folders are one, however the system lets each be written. */
function sameFolder(one: string, other: string): boolean {
  const [first, second] = [realFolder(one), realFolder(other)];
  return first !== null && second !== null && relative(first, second) === "";
}

/**
 * `path` (absolute) as git names it below `top`, or `null` when it lies
 * outside. A link is followed only on the way into the repository: the host
 * made that one. What lies below `top` is named as written, because a pull
 * request decides where the links in there lead.
 */
export function insideTop(top: string, path: string): string | null {
  for (const { at, ahead } of wayTo(path))
    if (ahead.length > 0 && sameFolder(at, top)) return ahead.join("/");
  return null;
}
