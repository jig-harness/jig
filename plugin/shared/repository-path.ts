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

/**
 * Every real folder on the way to `path` (absolute), from the file system's
 * root on, with the parts still ahead of it. Links on the way are followed;
 * a circle of links ends the way.
 */
function* wayTo(path: string): Generator<{ at: string; ahead: string[] }> {
  let { root: at } = parse(path);
  let ahead = normalize(path).slice(at.length).split(sep).filter(Boolean);
  for (let links = 0; links <= MOST_LINKS; ) {
    yield { at, ahead };
    const [name, ...rest] = ahead;
    if (name === undefined) return;
    ahead = rest;
    const next = join(at, name);
    const target = name === ".." ? null : linkTarget(next);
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

/** The links on the way to `path` (absolute): the real folder that holds each, and its name there. */
export function* linksOnTheWay(
  path: string,
): Generator<{ folder: string; name: string }> {
  for (const { at, ahead } of wayTo(path)) {
    const [name] = ahead;
    if (name !== undefined && name !== ".." && linkTarget(join(at, name)))
      yield { folder: at, name };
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
  for (const { at, ahead } of wayTo(path))
    if (ahead.length > 0 && sameFolder(at, top)) return ahead.join("/");
  return null;
}
