/**
 * The model families each runtime knows out of the box: the family alias a
 * route names, the model the alias names today, and the tier M0's mappings
 * give the family (modules/M0-instruction-architecture/mappings.md in the
 * Jig repository). This is the one place a release updates when a vendor
 * ships a new model under a family.
 *
 * The catalog holds model IDs for comparison and for targets that take IDs.
 * Newer models can be classified with a family before its alias points at them.
 */

/** M0's model tiers, cheapest first. */
export const M0_TIERS = [
  "scout",
  "execution",
  "strategic",
  "judgment",
] as const;
export type M0Tier = (typeof M0_TIERS)[number];

export interface ModelFamily {
  /** The family alias a configuration names. */
  alias: string;
  /** The model the alias names today. */
  model: string;
  /** Earlier model ids the family named and existing configurations may pin. */
  legacyModels?: readonly string[];
  /** Newer model ids of the family a configuration may pin before the alias names them. */
  newerModels?: readonly string[];
  tier: M0Tier;
}

export interface RuntimeFamilies {
  /** Whether delegation to this runtime passes the family alias. */
  takesAlias: boolean;
  families: readonly ModelFamily[];
}

const MODEL_FAMILIES: Readonly<Record<string, RuntimeFamilies>> = {
  "claude-code": {
    takesAlias: true,
    families: [
      { alias: "haiku", model: "claude-haiku-5-5", tier: "scout" },
      {
        alias: "sonnet",
        model: "claude-sonnet-5-5",
        newerModels: ["claude-sonnet-5-6"],
        tier: "execution",
      },
      {
        alias: "opus",
        model: "claude-opus-5-5",
        newerModels: ["claude-opus-5-6"],
        tier: "strategic",
      },
      {
        alias: "fable",
        model: "claude-fable-5-2",
        legacyModels: ["claude-fable-5-1"],
        tier: "judgment",
      },
    ],
  },
  codex: {
    takesAlias: false,
    families: [
      { alias: "luna", model: "gpt-6-luna", tier: "scout" },
      {
        alias: "terra",
        model: "gpt-6.1-terra",
        legacyModels: ["gpt-5.6-terra"],
        tier: "execution",
      },
      {
        alias: "sol",
        model: "gpt-6.2-sol",
        legacyModels: ["gpt-6.1-sol"],
        tier: "strategic",
      },
      {
        alias: "astra",
        model: "gpt-6.3-astra",
        legacyModels: ["gpt-6-astra"],
        tier: "judgment",
      },
    ],
  },
};

/** `runtime`'s known families, or `undefined` for a runtime with no list. */
export function familiesOf(runtime: string): RuntimeFamilies | undefined {
  return Object.hasOwn(MODEL_FAMILIES, runtime)
    ? MODEL_FAMILIES[runtime]
    : undefined;
}

/** The family `alias` names for `runtime`, or `undefined`. */
export function familyOf(
  runtime: string,
  alias: string,
): ModelFamily | undefined {
  return familiesOf(runtime)?.families.find((f) => f.alias === alias);
}

/** The family whose model id is `model` for `runtime`, or `undefined`. */
export function familyOfModel(
  runtime: string,
  model: string,
): ModelFamily | undefined {
  return familiesOf(runtime)?.families.find(
    (f) =>
      f.model === model ||
      f.legacyModels?.includes(model) ||
      f.newerModels?.includes(model),
  );
}

/**
 * The model spelling proposed for delegation. Claude's Agent tool takes
 * family aliases for open model fields. An explicitly configured ID passes
 * through for the caller to validate against the target tool.
 */
export function runtimeModel(runtime: string, alias: string): string {
  const known = familiesOf(runtime);
  if (known === undefined || known.takesAlias) return alias;
  return familyOf(runtime, alias)?.model ?? alias;
}

/** Resolve catalog aliases for comparison. An ID is opaque, including any snapshot date. */
function modelIdentity(runtime: string, name: string): string {
  const hasExtendedWindow = runtime === "claude-code" && name.endsWith("[1m]");
  const base = hasExtendedWindow ? name.slice(0, -"[1m]".length) : name;
  const family = familyOf(runtime, base);
  if (family === undefined) return name;
  return hasExtendedWindow ? `${family.model}[1m]` : family.model;
}

/**
 * Whether two names denote the same model in Jig's family catalog.
 * This is a catalog comparison. A client or provider may map its own aliases.
 */
export function sameModel(runtime: string, a: string, b: string): boolean {
  return modelIdentity(runtime, a) === modelIdentity(runtime, b);
}
