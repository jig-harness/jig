/**
 * The model families each runtime knows out of the box: the family alias a
 * route names, the model the alias names today, and the tier M0's mappings
 * give the family (modules/M0-instruction-architecture/mappings.md in the
 * Jig repository). This is the one place a release updates when a vendor
 * ships a new model under a family.
 *
 * Each runtime is given the model the alias names here, not the alias:
 * Claude Code resolves `sonnet` to whatever its own release calls the latest
 * Sonnet, so an alias would let a client update move a route. Claude Code's
 * launch environment, its settings layers included, still decides where it
 * maps an alias itself (a provider's `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, or a
 * third-party provider switch, under which an Anthropic model id may not
 * exist). A name outside the list passes as written. A family's newer models are classified with it
 * before its alias names them, so a configuration may pin one to compare it
 * with the model in use.
 */

import {
  claudeLaunchEnvironment,
  claudeSettingsFiles,
  type ModelEnvironment,
  settingsState,
} from "./claude-launch-environment.ts";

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
  /**
   * Whether the runtime's own environment can map an alias to a model: Claude
   * Code's `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, and its third-party provider
   * switches, under which a family's model id may not exist.
   */
  aliasesFromEnvironment?: boolean;
  families: readonly ModelFamily[];
}

const MODEL_FAMILIES: Readonly<Record<string, RuntimeFamilies>> = {
  "claude-code": {
    takesAlias: false,
    delegatesByAlias: true,
    aliasesFromEnvironment: true,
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

/** Claude Code's switches to a third-party provider (Bedrock, Vertex AI and others). */
export const CLAUDE_PROVIDER_SWITCHES: ReadonlySet<string> = new Set([
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
]);

/**
 * The launch environment this process sees, read again whenever the working
 * directory, the environment variables that pick the settings or the model,
 * or any settings file changes (a drive checks out a pull request between
 * deciding a pass and repairing its CI).
 */
let launch: { key: string; env: ModelEnvironment | null } | undefined;

const MODEL_VARIABLE =
  /^(CLAUDE_CONFIG_DIR$|CLAUDE_CODE_USE_|ANTHROPIC_DEFAULT_)/;

function defaultEnvironment(): ModelEnvironment | null {
  const dir = process.cwd();
  const files = claudeSettingsFiles(dir, process.env);
  const variables = Object.entries(process.env)
    .filter(([name]) => MODEL_VARIABLE.test(name))
    .sort(([a], [b]) => a.localeCompare(b));
  const key = JSON.stringify([
    dir,
    variables,
    files,
    files === null ? null : settingsState(files),
  ]);
  if (launch?.key !== key)
    launch = { key, env: claudeLaunchEnvironment(dir, process.env, files) };
  return launch.env;
}

/**
 * The model the environment names for `alias`: its
 * `ANTHROPIC_DEFAULT_<FAMILY>_MODEL` when set, else the alias itself while a
 * provider switch is set (any value: Claude Code releases have read
 * false-looking values differently), else `undefined`.
 */
function environmentModel(
  alias: string,
  env: ModelEnvironment,
): string | undefined {
  const pinned = env[`ANTHROPIC_DEFAULT_${alias.toUpperCase()}_MODEL`]?.trim();
  if (pinned !== undefined && pinned !== "") return pinned;
  for (const name of CLAUDE_PROVIDER_SWITCHES)
    if ((env[name] ?? "") !== "") return alias;
  return undefined;
}

/**
 * The model `runtime` is given for `alias`: the alias itself where the
 * runtime takes aliases or has no list; where the runtime's environment
 * maps aliases (`aliasesFromEnvironment`), what the launch environment
 * names for it, and the alias itself when that environment cannot be read;
 * else the model the alias names today. A name outside the list passes as
 * written. `env` is the launch environment, by default this process's with
 * Claude Code's settings layers applied (`claudeLaunchEnvironment`).
 */
export function runtimeModel(
  runtime: string,
  alias: string,
  env?: ModelEnvironment | null,
): string {
  const known = familiesOf(runtime);
  if (known === undefined || known.takesAlias) return alias;
  const family = familyOf(runtime, alias);
  if (family === undefined) return alias;
  if (known.aliasesFromEnvironment !== true) return family.model;
  const seen = env === undefined ? defaultEnvironment() : env;
  if (seen === null) return alias;
  return environmentModel(alias, seen) ?? family.model;
}

/** A model id's date (`-20241022`) or `-latest` suffix, which names the same model. */
const VERSION_SUFFIX = /-(?:\d{8}|latest)$/;

/**
 * Whether `a` and `b` name one model for `runtime`, whichever way each is
 * written: a family alias, the model `runtimeModel` gives for it, or that
 * id with a date or `-latest` suffix.
 */
export function sameModel(
  runtime: string,
  a: string,
  b: string,
  env?: ModelEnvironment | null,
): boolean {
  const id = (name: string) =>
    runtimeModel(runtime, name, env).replace(VERSION_SUFFIX, "");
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
