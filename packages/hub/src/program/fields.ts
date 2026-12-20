// Scope: the checks every part of the configuration file shares.
import { isAbsolute } from "node:path";

/** A stable ID as the contract carries it: at most 128 characters. */
const CONTRACT_ID = /^[A-Za-z0-9._-]{1,128}$/;
const FORGE_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export class ConfigurationError extends Error {}

export function exact(
  value: unknown,
  keys: string[],
): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(value, k))
  )
    throw new ConfigurationError("Missing or unknown configuration field");
}
export function path(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0"))
    throw new ConfigurationError("Invalid absolute path");
  return value;
}

export function fail(problem: string): never {
  throw new ConfigurationError(problem);
}

export function contractId(value: unknown, field: string): string {
  return typeof value === "string" && CONTRACT_ID.test(value)
    ? value
    : fail(`Invalid ${field}`);
}

export function forgeName(value: unknown, field: string): string {
  return typeof value === "string" && FORGE_NAME.test(value)
    ? value
    : fail(`Invalid ${field}`);
}

/** A list of `1..most` members, no two of which `identify` names alike. */
export function list<Item>(
  value: unknown,
  field: string,
  most: number,
  read: (item: unknown) => Item,
  identify: (item: Item) => string,
): readonly Item[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > most)
    return fail(`Invalid ${field}`);
  const items = value.map(read);
  if (new Set(items.map(identify)).size !== items.length)
    return fail(`Repeated entry in ${field}`);
  return items;
}
