// Scope: the checks every part of the configuration file shares.
import { isAbsolute } from "node:path";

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
