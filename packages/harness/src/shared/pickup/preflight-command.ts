import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { JigError } from "../../../../../plugin/shared/outcome.ts";
import { doItemSection } from "../../../../../plugin/shared/pickup/overlay.ts";

export const FIELD = "do_item.preflight_command";

/** The `do_item` section holds a preflight setting that is not a command. */
class PreflightConfigError extends JigError<"invalid-preflight-command"> {
  constructor(reason: string) {
    super("invalid-preflight-command", reason);
  }
}

/** A setting's value as a command; `null` for none, an error for anything else. */
export function asCommand(value: unknown, where: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "")
    throw new PreflightConfigError(
      `${FIELD} must be a shell command (nonempty text)${where}`,
    );
  return value;
}

/**
 * The command a configuration sets, `null` when it sets none. A value
 * that is not a nonempty string is an error naming the field.
 */
export function preflightCommandOf(
  overlay: Record<string, unknown> | null,
): string | null {
  const section = doItemSection(overlay);
  if (section === undefined || section === null) return null;
  if (!isRecord(section))
    throw new PreflightConfigError("do_item must be a mapping");
  return asCommand(section.preflight_command, "");
}
