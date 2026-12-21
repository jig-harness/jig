import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../../../plugin/shared/agent-harness/port.ts";
import {
  familyOf,
  familyOfModel,
} from "../../../../plugin/shared/model-families.ts";
import type { Runner } from "./config.ts";

// Providers can wrap an upstream model ID. Versioned vendor IDs include
// historical forms such as claude-3-5-haiku-20241022.
const CLAUDE_MODELS = [
  CLAUDE_CODE_RUNTIME,
  /^claude-(?:\d+(?:[.-]\d+)*-)?([a-z]+)(?:-\d+(?:[.-]\d+)*)?(?:-latest)?$/,
] as const;
const GPT_MODELS = [
  CODEX_RUNTIME,
  /^gpt-\d+(?:\.\d+)*-([a-z]+)(?:-\d+(?:-\d+)*)?$/,
] as const;
const MODEL_NAMES = {
  claude: [CLAUDE_MODELS],
  codex: [GPT_MODELS],
  antigravity: [],
  opencode: [CLAUDE_MODELS, GPT_MODELS],
};

export function runnerModelTier({ kind, model }: Runner) {
  const id =
    kind === "opencode"
      ? (model.split("#", 1)[0]?.split("/").at(-1) ?? "")
      : model;
  for (const [runtime, versioned] of MODEL_NAMES[kind]) {
    const alias = versioned.exec(id)?.[1] ?? id;
    const family = familyOfModel(runtime, id) ?? familyOf(runtime, alias);
    if (family) return family.tier;
  }
  return undefined;
}

export function scoutPickupRefusal({ name }: Runner): string {
  return `${name} uses a Scout model and cannot take pickups (ADR-0009). Remove pickup from its stages or choose another model.`;
}
