/** Refuse the keys of a configuration mapping that no setting reads. */
import { failed, type Outcome } from "../../../../plugin/shared/outcome.ts";

type Checked<T> = Outcome<T, "invalid">;

const invalid = (reason: string): Checked<never> => failed("invalid", reason);

/**
 * The refusal of a mapping's keys that `known` does not list, naming the
 * setting `where` and the keys it knows; `null` when every key is known. The
 * `dispatch` section and each mapping in it refuse an unknown key, since a
 * misspelt key would silently keep the default it was written to change.
 */
export function unknownKeys(
  where: string,
  value: Record<string, unknown>,
  known: readonly string[],
): Checked<never> | null {
  const unknown = Object.keys(value).filter((k) => !known.includes(k));
  return unknown.length === 0
    ? null
    : invalid(
        `${where} has unknown key(s): ${unknown.join(", ")} (known: ${known.join(", ")})`,
      );
}
