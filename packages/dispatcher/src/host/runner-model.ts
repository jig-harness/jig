import {
  familyOf,
  familyOfModel,
} from "../../../../plugin/shared/model-families.ts";
import type { Runner } from "./config.ts";

// Providers can wrap an upstream model ID. Versioned vendor IDs include
// historical forms such as claude-3-5-haiku-20241022.
const CLAUDE =
  /^claude-(?:\d+(?:[.-]\d+)*-)?([a-z]+)(?:-\d+(?:[.-]\d+)*)?(?:-latest)?$/;
const GPT = /^gpt-\d+(?:\.\d+)*-([a-z]+)(?:-\d+(?:-\d+)*)?$/;

function family(runtime: string, model: string, alias?: string) {
  return familyOfModel(runtime, model) ?? familyOf(runtime, alias ?? model);
}

export function runnerModelTier({ kind, model }: Runner) {
  const id =
    kind === "opencode"
      ? (model.split("#", 1)[0]?.split("/").at(-1) ?? "")
      : model;
  if (kind === "claude" || kind === "opencode") {
    const claude = family("claude-code", id, CLAUDE.exec(id)?.[1]);
    if (claude) return claude.tier;
  }
  if (kind === "codex" || kind === "opencode")
    return family("codex", id, GPT.exec(id)?.[1])?.tier;
  return undefined;
}

export function scoutPickupRefusal({ name }: Runner): string {
  return `${name} uses a Scout model and cannot take pickups (ADR-0009). Remove pickup from its stages or choose another model.`;
}
