import {
  readConfig,
  withSource,
} from "../../../../../plugin/shared/consumer.ts";
import { DEFAULT_BLOCK } from "./execution-plan.ts";
import { doItemSection } from "../../../../../plugin/shared/pickup/overlay.ts";

/**
 * The configured block name; the default when the repository sets none. An
 * error names the file or variable that set the field.
 */
export function executionPlanBlock(
  overlay: Record<string, unknown> | null = readConfig(),
): string {
  try {
    return blockName(overlay);
  } catch (err) {
    throw overlay === null
      ? err
      : withSource(overlay, ["do_item", "do_issue"], err);
  }
}

function blockName(overlay: Record<string, unknown> | null): string {
  const section = doItemSection(overlay);
  if (section === undefined || section === null) return DEFAULT_BLOCK;
  if (typeof section !== "object" || Array.isArray(section))
    throw new Error("do_item must be a mapping");
  const block = (section as Record<string, unknown>).execution_plan_block;
  if (block === undefined || block === null) return DEFAULT_BLOCK;
  if (typeof block !== "string" || !/^[A-Za-z0-9][\w.-]*$/.test(block))
    throw new Error(
      "do_item.execution_plan_block must be a fenced-block name such as execution-plan-v1",
    );
  return block;
}
