// Scope: which private file holds the token of each repository owner, as the
// publisher's settings name them for publishing and again for merging.
import { isAbsolute, resolve } from "node:path";

export class SettingsProblem extends Error {
  override name = "SettingsProblem";
}

export function fail(field: string): never {
  throw new SettingsProblem(`The publisher settings have an invalid ${field}`);
}

export const ownerOf = (repo: string) => repo.slice(0, repo.indexOf("/"));

export function record(value: unknown, field: string): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : fail(field);
}

/** For each owner (lower case), the file that holds that owner's token. */
export type OwnerFiles = Readonly<Record<string, string>>;

const filePath = (value: unknown): value is string =>
  typeof value === "string" && isAbsolute(value);

/** One `tokenFile` serves the repositories of one owner. `tokenFiles` names a
 * file for each owner, and an owner without one is refused by name. `within`
 * is the section of the settings that a problem is reported in. */
export function ownerFiles(
  { tokenFile, tokenFiles }: Record<string, unknown>,
  owners: readonly string[],
  within = "",
): OwnerFiles {
  const one = `${within}tokenFile`;
  const each = `${within}tokenFiles`;
  if ((tokenFile === undefined) === (tokenFiles === undefined))
    return fail(`${one}: name tokenFile or tokenFiles`);
  if (tokenFile !== undefined) {
    if (!filePath(tokenFile)) return fail(one);
    if (owners.length !== 1)
      return fail(
        `${one}: one file serves one owner, name tokenFiles for ${owners.join(" and ")}`,
      );
    return { [owners[0] ?? ""]: tokenFile };
  }
  const files = record(tokenFiles, each);
  const missing = owners.find((owner) => !filePath(files[owner]));
  if (missing !== undefined) return fail(`${each}: no file for ${missing}`);
  const extra = Object.keys(files).find((owner) => !owners.includes(owner));
  if (extra !== undefined)
    return fail(`${each}: an owner without a repository, ${extra}`);
  const byPath = new Map<string, string>();
  for (const [owner, file] of Object.entries(files as OwnerFiles)) {
    const other = byPath.get(resolve(file));
    if (other !== undefined)
      return fail(`${each}: two owners with one file, ${other} and ${owner}`);
    byPath.set(resolve(file), owner);
  }
  return files as OwnerFiles;
}
