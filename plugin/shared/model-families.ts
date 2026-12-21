/**
 * The model families each runtime knows out of the box: the family alias a
 * route names, the model the alias names today, and the tier M0's mappings
 * give the family (modules/M0-instruction-architecture/mappings.md in the
 * Jig repository). This is the one place a release updates when a vendor
 * ships a new model under a family.
 *
 * Each runtime is given the model the alias names here, never the alias:
 * Claude Code resolves `sonnet` to whatever its own release calls the latest
 * Sonnet, so an alias would let a client update move a route. A name outside
 * the list passes as written. A family's newer models are classified with it
 * before its alias names them, so a configuration may pin one to compare it
 * with the model in use.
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
  /** Whether the runtime takes the alias as its model; else the family's model id. */
  takesAlias: boolean;
  /** Whether a delegated agent (Claude Code's Agent tool) takes only a family alias. */
  delegatesByAlias?: boolean;
  families: readonly ModelFamily[];
}

const MODEL_FAMILIES: Readonly<Record<string, RuntimeFamilies>> = {
  "claude-code": {
    takesAlias: false,
    delegatesByAlias: true,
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
 * The model `runtime` is given for `alias`: the alias itself where the
 * runtime takes aliases or has no list, else the model the alias names
 * today; a name outside the list passes as written.
 */
export function runtimeModel(runtime: string, alias: string): string {
  const known = familiesOf(runtime);
  if (known === undefined || known.takesAlias) return alias;
  return familyOf(runtime, alias)?.model ?? alias;
}

/** A model id's date (`-20241022`) or `-latest` suffix, which names the same model. */
const VERSION_SUFFIX = /-(?:\d{8}|latest)$/;

/**
 * Whether `a` and `b` name one model for `runtime`, whichever way each is
 * written: a family alias, the model id it names, or that id with a date
 * or `-latest` suffix.
 */
export function sameModel(runtime: string, a: string, b: string): boolean {
  const id = (name: string) =>
    (familyOf(runtime, name)?.model ?? name).replace(VERSION_SUFFIX, "");
  return id(a) === id(b);
}

/**
 * The model a delegated agent of `runtime` is given for `name`: as written
 * where its delegation takes only a family alias (Claude Code's Agent tool),
 * else the model `runtimeModel` gives.
 */
export function delegateModel(runtime: string, name: string): string {
  return familiesOf(runtime)?.delegatesByAlias === true
    ? name
    : runtimeModel(runtime, name);
}
