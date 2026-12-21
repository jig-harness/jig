/**
 * The model a drive's passes run on.
 *
 * A pass is one round's agent process. When it is Claude Code's CLI
 * (`claude`, a documented pass command), the driver decides its model, in
 * this order:
 *
 *   1. `--pass-model` on `drive.ts`, for one run: it replaces the pass
 *      command's own `--model`, or is added after `claude`;
 *   2. the pass command's own `--model`, a family alias given as the model
 *      id it names (the arm command `arm-drive.ts` builds carries the
 *      configured model there, and the driver log then names the setting it
 *      came from); an own `--model` that names no model (empty, or not one
 *      word) is reported as none;
 *   3. `drive.pass_model`, else `sonnet`, added after `claude`.
 *
 * A CI-repair pass follows the same decision, except that a pass running on
 * a provider account whose harness cannot name a model on that provider
 * keeps a model the command named as written (`ciRepairPassModel`): the
 * dispatcher pinned the account's model there, and a consumer's
 * `routing.subagents.ci_repair` alias is subscription-oriented. A harness
 * that names a model on a provider still validates the role's model against
 * the account's provider and may replace the pin. The kept model is the one
 * the command as given to `drive.ts` named, not the configured default the
 * driver adds to a command that named none, and the trusted routing table is
 * validated either way.
 *
 * A value is a model id, a family alias (given to Claude Code as the model
 * id the family names in `plugin/shared/model-families.ts`, so a client
 * update cannot move it) or a complexity tier (`simple`, `standard`, `complex`; the legacy
 * `execution` and `strategic` read as `standard` and `complex`), which
 * resolves through the same tier-to-model table as the implementer's route
 * (`routing.models.claude-code`).
 *
 * When it is Codex's (`codex`, the other documented pass command,
 * `pass-command.ts`), the model is the pass command's own (`-m`, `--model`),
 * else the standard tier of `routing.models.codex` (by default `terra`),
 * given as the model the family names today (`plugin/shared/model-families.ts`)
 * and added after `exec`. A family alias Codex knows, named by
 * `--pass-model` or a tier, is given as its model too. `drive.pass_model` and
 * `--pass-model` differ: the setting is Claude Code's, while the flag
 * overrides either vendor and resolves tiers through that vendor's row.
 *
 * An OpenCode pass keeps its own model (including the dispatched account's
 * default), else it uses a standard-tier routing cell compatible with the
 * pinned provider. An explicit `--pass-model` overrides the pass command.
 *
 * A drive the dispatcher starts runs as the `rearm` stage
 * (`ROUTING_STAGE_ENV`): each tier above resolves through that stage's row
 * of `routing.stages` where it sets the cell, and with no `drive.pass_model`
 * a Claude Code pass runs on the stage's standard cell where the row sets
 * one, before the `sonnet` default.
 *
 * Only the model option is read or written: the rest of the pass command
 * stays as the caller gave it, and a pass command of any other tool (a
 * wrapper, a shell) chooses its own model, so `--pass-model` is refused for
 * it rather than guessed into its grammar.
 */
import { basename } from "node:path";
import { formatDisplayValue } from "../../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import {
  runtimeModel,
  sameModel,
} from "../../../../../../plugin/shared/model-families.ts";
import { canonicalStage } from "../../../../../../plugin/shared/stage-aliases.ts";
import {
  RoutingError,
  routingModelCell,
  subagentModelCell,
  type Stage,
  STAGES,
  tierNamed,
} from "../../../../../../plugin/shared/pickup/routing.ts";
import { codex } from "../../../../../../plugin/shared/agent-harness/codex.ts";
import {
  defaultHarness,
  harnessOfProgram,
} from "../../../../../../plugin/shared/agent-harness/index.ts";
import type {
  AgentHarness,
  ProviderModelRoute,
} from "../../../../../../plugin/shared/agent-harness/port.ts";
import {
  passVendor,
  PROVIDER_IDENTITY,
  PROVIDER_IDENTITY_VARIABLE,
  PROVIDER_MODEL_VARIABLE,
} from "./identity.ts";
import {
  DEFAULT_PASS_MODEL,
  PASS_MODEL_PATTERN,
  passModelSetting,
  readOptionalOverlay,
} from "../../../../../../plugin/shared/drive/overlay.ts";

/** The runtime whose row of `routing.models` a pass's tier resolves through. */
export const PASS_RUNTIME = "claude-code";

/** The runtime row, and its tier, a Codex pass's model comes from. */
const CODEX_RUNTIME = "codex";
const CODEX_TIER = "standard";

/** The tier a stage's row names a pass's model with, for either runtime. */
const PASS_TIER = "standard";

/**
 * The variable naming the launch stage a drive runs as: the dispatcher's
 * wrapper sets it to `rearm` for the drives it starts, so their passes read
 * that stage's row of `routing.stages`. The driver reads the variable when
 * it names a stage, so a drive started with it inherited selects that row;
 * unset, a drive runs as no stage, on the all-stages row.
 */
export const ROUTING_STAGE_ENV = "DRIVE_PR_ROUTING_STAGE";

/** The stage `ROUTING_STAGE_ENV` names, `undefined` when it names none. */
export function passStage(
  env: Record<string, string | undefined> = process.env,
): Stage | undefined {
  const value = (env[ROUTING_STAGE_ENV] ?? "").trim();
  return (STAGES as readonly string[]).includes(value)
    ? (value as Stage)
    : undefined;
}

/** A pass model and where it came from, for the driver log. */
export interface PassModel {
  model: string;
  source: string;
  /**
   * The family alias `model` was resolved from, when it was one: a command
   * that starts somewhere else (a drive's tab) carries it, so the alias is
   * resolved again in the environment the pass starts in.
   */
  alias?: string;
}

/** `model` resolved from `written`, carrying the alias when the two differ. */
function fromAlias(model: string, written: string, source: string): PassModel {
  return model === written
    ? { model, source }
    : { model, source, alias: written };
}

/** A `--pass-model` value the driver cannot use: a usage error (exit 2). */
export class PassModelUsageError extends Error {}

/**
 * The model `value` names: a complexity tier resolved through the selected
 * runtime's `routing.models` row, anything else as written, each given as
 * the model the runtime takes for it (Codex's model id for a family alias).
 * `where` names the value's origin in the source and in errors.
 */
export function resolveModelValue(
  value: string,
  where: string,
  overlay: () => Record<string, unknown> = readOptionalOverlay,
  runtime = PASS_RUNTIME,
  stage?: Stage,
): PassModel {
  if (!PASS_MODEL_PATTERN.test(value))
    throw new PassModelUsageError(
      `${where} must be one word naming a model, a Claude Code alias or a complexity tier (got ${formatDisplayValue(value)})`,
    );
  const tier = tierNamed(value);
  if (tier === undefined) {
    const model = runtimeModel(runtime, value);
    return fromAlias(
      model,
      value,
      model === value ? where : `${where}: the model ${value} names`,
    );
  }
  const cell = routingModelCell(overlay(), runtime, tier, stage);
  if (cell === undefined)
    throw new RoutingError(
      `${where} names the ${tier} tier, but routing.models has no ${runtime} row to resolve it through`,
    );
  const named =
    value === tier ? `the ${tier} tier` : `the ${tier} tier (${value})`;
  const model = runtimeModel(runtime, cell.model);
  return fromAlias(
    model,
    cell.model,
    `${where}: ${named}, ${cell.field}${model === cell.model ? "" : ` (${cell.model})`}`,
  );
}

/**
 * The model the configuration asks for: `drive.pass_model`, a tier resolved
 * at `stage`; else, at a stage whose row of `routing.stages` sets the
 * standard tier's model, that model; else `sonnet`.
 */
export function configuredPassModel(
  stage?: Stage,
  overlay: () => Record<string, unknown> = readOptionalOverlay,
  setting: () => string | undefined = passModelSetting,
): PassModel {
  const value = setting();
  if (value !== undefined)
    return resolveModelValue(
      value,
      "drive.pass_model",
      overlay,
      PASS_RUNTIME,
      stage,
    );
  const own = stageCell(overlay, PASS_RUNTIME, stage);
  if (own !== undefined) {
    const model = runtimeModel(PASS_RUNTIME, own.model);
    return fromAlias(
      model,
      own.model,
      `${own.field}; drive.pass_model is not set${model === own.model ? "" : ` (${own.model})`}`,
    );
  }
  const model = runtimeModel(PASS_RUNTIME, DEFAULT_PASS_MODEL);
  return fromAlias(
    model,
    DEFAULT_PASS_MODEL,
    `the default; drive.pass_model is not set${model === DEFAULT_PASS_MODEL ? "" : ` (${DEFAULT_PASS_MODEL})`}`,
  );
}

/** The standard tier's cell of `stage`'s own row for `runtime`, `undefined` where the row sets none. */
function stageCell(
  overlay: () => Record<string, unknown>,
  runtime: string,
  stage: Stage | undefined,
) {
  if (stage === undefined) return undefined;
  const values = overlay();
  // Only a row that names a standard-tier cell is a candidate; the rest of
  // the routing table is validated when one is, never to find that none is.
  if (!namesStageCell(values, runtime, stage)) return undefined;
  const cell = routingModelCell(values, runtime, PASS_TIER, stage);
  return cell?.stage === true ? cell : undefined;
}

/**
 * Whether `routing.stages.<stage>.models.<runtime>` names a standard-tier
 * cell (or its legacy `execution` key), read without validating. The row may
 * be written under a configuration name of the stage (`drive` for `rearm`).
 */
function namesStageCell(
  values: Record<string, unknown>,
  runtime: string,
  stage: Stage,
): boolean {
  const stages = walk(walk(values, "routing"), "stages");
  if (typeof stages !== "object" || stages === null) return false;
  return Object.keys(stages).some(
    (name) =>
      canonicalStage(name) === stage &&
      namesRowCell(walk(walk(stages, name), "models"), runtime),
  );
}

function walk(node: unknown, key: string): unknown {
  return typeof node === "object" && node !== null
    ? (node as Record<string, unknown>)[key]
    : undefined;
}

/** Whether one stage row's `models` names a standard-tier cell for `runtime`. */
function namesRowCell(models: unknown, runtime: string): boolean {
  // A present but malformed `models` or runtime row is routed to validation,
  // which refuses it, rather than read as an absent cell.
  if (models === undefined) return false;
  if (typeof models !== "object" || models === null) return true;
  const row = (models as Record<string, unknown>)[runtime];
  if (row === undefined) return false;
  if (typeof row !== "object" || row === null) return true;
  const tiers = row as Record<string, unknown>;
  return PASS_TIER in tiers || "execution" in tiers;
}

/** A Codex pass's model as the configuration asks for it; `model` is `null` when Codex's own configuration decides. */
export interface CodexPassModel {
  model: string | null;
  source: string;
}

/**
 * The model the configuration asks for a Codex pass: the standard tier of
 * `routing.models.codex`, its default included, given as the model the
 * family names; none only where no row names one.
 */
export function configuredCodexModel(
  overlay: () => Record<string, unknown> = readOptionalOverlay,
  stage?: Stage,
): CodexPassModel {
  const cell = routingModelCell(overlay(), CODEX_RUNTIME, CODEX_TIER, stage);
  if (cell === undefined)
    return {
      model: null,
      source: `Codex's own configuration; routing.models.${CODEX_RUNTIME} names no ${CODEX_TIER} model`,
    };
  const model = runtimeModel(CODEX_RUNTIME, cell.model);
  return {
    model,
    source: `${cell.field}${model === cell.model ? "" : ` (${cell.model})`}`,
  };
}

/** The words that take the model as the next word: the pass command's harness's (`--model` for both tools, and Codex's `-m`). */
function modelFlags(argv: readonly string[]): ReadonlySet<string> {
  return new Set(harnessOfProgram(argv[0])?.modelFlags ?? ["--model"]);
}

/** Where the model option sits in a `claude` or `codex` argv, and its value. */
function modelOption(
  argv: readonly string[],
): { index: number; width: 1 | 2; value: string } | null {
  const flags = modelFlags(argv);
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--") break;
    if (flags.has(word) && i + 1 < argv.length)
      return { index: i, width: 2, value: argv[i + 1] as string };
    const equals = [...flags].find(
      (flag) => flag.startsWith("--") && word.startsWith(`${flag}=`),
    );
    if (equals !== undefined)
      return { index: i, width: 1, value: word.slice(equals.length + 1) };
    const short = [...flags].find(
      (flag) =>
        /^-[^-]$/.test(flag) && word.startsWith(flag) && word.length > 2,
    );
    if (short !== undefined)
      return { index: i, width: 1, value: word.slice(word[2] === "=" ? 3 : 2) };
  }
  return null;
}

/**
 * `argv` without a `claude` or `codex` pass's model option, so a check that
 * reads the PR number out of the pass command does not read it out of a
 * model id.
 */
export function withoutModel(argv: readonly string[]): string[] {
  if (passVendor(argv) === null) return [...argv];
  let rest = [...argv];
  for (let own = modelOption(rest); own !== null; own = modelOption(rest))
    rest = [...rest.slice(0, own.index), ...rest.slice(own.index + own.width)];
  return rest;
}

/**
 * `argv` with its model set to `model` in its harness's form: every own
 * model option removed, then the harness's own placement (Claude Code's
 * `--model` where the first was, else after `claude`; Codex's `-m` after
 * `exec`, after `codex` when it has none). A command no harness starts takes
 * the default harness's form.
 */
export function withHarnessModel(
  argv: readonly string[],
  model: string,
): string[] {
  const harness = harnessOfProgram(argv[0]) ?? defaultHarness();
  return harness.withModel(
    withoutModel(argv),
    model,
    modelOption(argv)?.index ?? null,
  );
}

/**
 * Whether `argv` names a usable model: a model option whose value is one
 * word (`PASS_MODEL_PATTERN`). The dispatcher's pin and the driver's own
 * default both reach a decided pass command as `--model`, so the model
 * option alone cannot say which one a caller is looking at.
 */
export function passCommandNamesModel(argv: readonly string[]): boolean {
  const own = modelOption(argv);
  return own !== null && PASS_MODEL_PATTERN.test(own.value);
}

/**
 * The CI repair pass's model for the role's `written` model: as written
 * where a Claude Code command chooses its own settings, for Claude Code to
 * resolve under them; else the model `runtimeModel` gives.
 */
function repairModel(
  runtime: string,
  written: string,
  argv: readonly string[],
): string {
  return runtime === PASS_RUNTIME && loadsOwnSettings(argv)
    ? written
    : runtimeModel(runtime, written);
}

/**
 * Whether the pass's own pinned model is `model`: however either is written,
 * or, where the command chooses its own settings (which may map an alias to
 * another model), only when both are written alike.
 */
function keepsPinned(
  runtime: string,
  pinned: string | undefined,
  model: string,
  argv: readonly string[],
): boolean {
  if (pinned === undefined) return false;
  return loadsOwnSettings(argv)
    ? pinned === model
    : sameModel(runtime, pinned, model);
}

/**
 * Apply an explicit CI-repair role to a registered pass command, keeping the
 * provider account's pinned `--model` (see the module header).
 * `commandNamesModel` says whether the pass command as given to `drive.ts`
 * named one: only a dispatcher's pin counts, not the model the driver's own
 * default adds to a command that named none. A declared context window can
 * keep that pin only when the dispatcher also declared the matching model.
 */
export function ciRepairPassModel(
  argv: string[],
  overlay = readOptionalOverlay,
  stage?: Stage,
  provider = pinnedProvider(),
  commandNamesModel = true,
): string[] {
  const harness = harnessOfProgram(argv[0]);
  if (harness === null) return argv;
  const own = modelOption(argv);
  // Read the trusted routing table before any early return, so a malformed
  // `routing.subagents` entry is still refused while the pin stands
  // (`subagentModelCell` validates the whole table). The cell itself is only
  // applied below.
  const cell = subagentModelCell(
    overlay(),
    harness.runtime,
    "ci_repair",
    stage,
  );
  // A provider account pins its launch's model on the pass command (the
  // dispatcher's `driveCommand()` passes it to `withHarnessModel`), and a
  // harness that cannot name a model on a provider has no way to check a
  // consumer's routing alias against that account: the pin stands, rather
  // than being replaced by the repository's subscription-oriented `ci_repair`
  // alias or refused for a declared context window. A provider-aware harness
  // still validates the role's model against the account below.
  if (
    commandNamesModel &&
    own !== null &&
    PASS_MODEL_PATTERN.test(own.value) &&
    provider !== undefined &&
    harness.parseProviderModel === undefined
  ) {
    const declared = process.env[PROVIDER_MODEL_VARIABLE];
    if (
      process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== undefined &&
      declared !== own.value
    )
      throw new RoutingError(
        `the pass command's model cannot be kept with a declared context window unless ${PROVIDER_MODEL_VARIABLE} names the same model`,
      );
    console.error(
      `  CI repair pass model: ${own.value} (the pass command's own model, kept on a provider account).`,
    );
    return argv;
  }
  if (cell === undefined) return argv;
  const model = repairModel(harness.runtime, cell.model, argv);
  if (harness.parseProviderModel !== undefined) {
    const qualified = harness.parseProviderModel(model);
    if (qualified === null)
      throw new RoutingError(
        `${cell.field} must name a provider-qualified model for ${harness.runtime}`,
      );
    if (provider !== undefined && qualified.provider !== provider)
      throw new RoutingError(
        `${cell.field} must name a model on provider ${provider}`,
      );
  }
  const pinned = own?.value;
  if (
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== undefined &&
    !keepsPinned(harness.runtime, pinned, model, argv)
  )
    throw new RoutingError(
      `${cell.field} cannot replace the model of a pass with a declared context window`,
    );
  console.error(`  CI repair pass model: ${model} (${cell.field}).`);
  return withHarnessModel(argv, model);
}

/**
 * `argv` with its `--model` set to `model`: every own `--model` removed and
 * one put where the first was, else added after `claude`.
 */
function withModel(argv: readonly string[], model: string): string[] {
  const rest = withoutModel(argv);
  const at = modelOption(argv)?.index ?? 1;
  return [...rest.slice(0, at), "--model", model, ...rest.slice(at)];
}

/** Replace a Codex pass's model with `-m model` after `exec` (after `codex` when it has none). */
function withCodexModel(argv: readonly string[], model: string): string[] {
  return codex.withModel(withoutModel(argv), model, null);
}

/** The pass command the driver runs, and the model it runs on. */
export interface EffectivePass {
  argv: string[];
  /** `null` when the pass command chooses its own model. */
  model: string | null;
  source: string;
  /** The family alias a Claude Code pass's `model` was resolved from, when it was one. */
  alias?: string;
}

/** The driver log's line naming the pass model and where it came from. */
export function passModelLine(pass: EffectivePass): string {
  return pass.model === null
    ? `pass model: ${pass.source}`
    : `pass model: ${pass.model} (${pass.source})`;
}

/** The configured model, or `null` when the configuration cannot say. */
function configuredOrNull(configured: () => PassModel): PassModel | null {
  try {
    return configured();
  } catch (error) {
    swallow(error, "the configured pass model only names a source here");
    return null;
  }
}

/** Claude Code options that load settings beside the layers Jig reads. */
const SETTINGS_OPTIONS = ["--settings", "--setting-sources"];

/**
 * Whether a Claude Code pass command chooses its own settings
 * (`--settings`, `--setting-sources`): a provider switch or a family's model
 * override may come from them, so its launch environment is unknown.
 */
function loadsOwnSettings(argv: readonly string[]): boolean {
  return argv.some((word) =>
    SETTINGS_OPTIONS.some(
      (option) => word === option || word.startsWith(`${option}=`),
    ),
  );
}

/**
 * `chosen` as a Claude Code pass command carries it: the family alias as
 * written where the command chooses its own settings, for Claude Code to
 * resolve under them; else the model itself.
 */
function launchedModel(argv: readonly string[], chosen: PassModel): PassModel {
  return chosen.alias !== undefined && loadsOwnSettings(argv)
    ? {
        model: chosen.alias,
        source: `${chosen.source}, as written: the pass command chooses its own settings`,
      }
    : chosen;
}

/**
 * A pass command's own `--model`: the model it names, with the setting it
 * came from when the configuration resolves to the same model; none when the
 * value names no model.
 */
function ownModel(
  argv: readonly string[],
  value: string,
  configured: () => PassModel,
): EffectivePass {
  if (!PASS_MODEL_PATTERN.test(value))
    return {
      argv: [...argv],
      model: null,
      source: `the pass command's own --model ${formatDisplayValue(value)}, which names no model`,
    };
  const config = configuredOrNull(configured);
  const model = loadsOwnSettings(argv)
    ? value
    : runtimeModel(PASS_RUNTIME, value);
  return {
    argv: model === value ? [...argv] : withModel(argv, model),
    model,
    source:
      config !== null && sameModel(PASS_RUNTIME, config.model, model)
        ? `${config.source}, as the pass command's --model`
        : `the pass command's own --model${model === value ? "" : ` ${value}`}`,
    ...(model === value ? {} : { alias: value }),
  };
}

/**
 * `pass` once its final command `argv` is known (the pass arguments added):
 * where a Claude Code command chooses its own settings, a model resolved
 * from a family alias goes back to the alias, for Claude Code to resolve
 * under them.
 */
export function withOwnSettings(
  pass: EffectivePass,
  argv: readonly string[],
): EffectivePass {
  if (
    pass.alias === undefined ||
    harnessOfProgram(argv[0])?.runtime !== PASS_RUNTIME ||
    !loadsOwnSettings(argv)
  )
    return { ...pass, argv: [...argv] };
  return {
    argv: withModel(argv, pass.alias),
    model: pass.alias,
    source: `${pass.source}, as written: the pass command chooses its own settings`,
  };
}

/**
 * A Codex pass command with its model decided: its own, else the
 * configured one, else none.
 */
function codexPass(
  argv: readonly string[],
  configured: () => CodexPassModel,
): EffectivePass {
  const own = modelOption(argv);
  if (own !== null) {
    if (!PASS_MODEL_PATTERN.test(own.value))
      return {
        argv: [...argv],
        model: null,
        source: `the pass command's own model ${formatDisplayValue(own.value)}, which names no model`,
      };
    let config: CodexPassModel | null = null;
    try {
      config = configured();
    } catch (error) {
      swallow(error, "the configured Codex model only names a source here");
    }
    return {
      argv: [...argv],
      model: own.value,
      source:
        config?.model === own.value
          ? `${config.source}, as the pass command's -m`
          : "the pass command's own model",
    };
  }
  const chosen = configured();
  return chosen.model === null
    ? { argv: [...argv], model: null, source: chosen.source }
    : {
        argv: withCodexModel(argv, chosen.model),
        model: chosen.model,
        source: chosen.source,
      };
}

interface ProviderPassContext {
  stage?: Stage | undefined;
  provider?: string | undefined;
  overlay?: () => Record<string, unknown>;
}

/** The account's pinned provider when this drive was launched under one. */
function pinnedProvider(): string | undefined {
  const identity = process.env[PROVIDER_IDENTITY_VARIABLE] ?? "";
  return PROVIDER_IDENTITY.test(identity) ? identity.split(":")[1] : undefined;
}

/** The first standard-tier cell compatible with the account's provider. */
function configuredProviderModel(
  runtime: string,
  parseProviderModel: (model: string) => ProviderModelRoute | null,
  context: ProviderPassContext,
): PassModel | null {
  const values = (context.overlay ?? readOptionalOverlay)();
  for (const stage of [context.stage, undefined]) {
    const cell = routingModelCell(values, runtime, PASS_TIER, stage);
    if (cell === undefined) continue;
    const model = parseProviderModel(cell.model);
    if (model === null)
      throw new RoutingError(
        `${cell.field} must name a provider-qualified model for ${runtime}`,
      );
    if (context.provider === undefined || model.provider === context.provider)
      return { model: cell.model, source: cell.field };
  }
  return null;
}

/** Resolve a registered harness's explicit, command or configured model in order. */
function registeredModel(
  harness: AgentHarness,
  own: string | undefined,
  flag: string | undefined,
  resolve: (value: string, where: string, runtime?: string) => PassModel,
  context: ProviderPassContext,
): PassModel | null {
  if (flag !== undefined) return resolve(flag, "--pass-model", harness.runtime);
  const parse = harness.parseProviderModel;
  if (parse === undefined) return null;
  if (own !== undefined)
    return { model: own, source: "the pass command's own model" };
  return configuredProviderModel(harness.runtime, parse, context);
}

/** A pass of a registered harness: the explicit override, then a provider-qualified command option or routing cell. */
function registeredPass(
  argv: readonly string[],
  flag: string | undefined,
  resolve: (value: string, where: string, runtime?: string) => PassModel,
  context: ProviderPassContext,
): EffectivePass {
  const other = harnessOfProgram(argv[0]);
  const own = modelOption(argv);
  const chosen =
    other === null
      ? null
      : registeredModel(other, own?.value, flag, resolve, context);
  if (other === null || chosen === null)
    return {
      argv: [...argv],
      model: null,
      source: `chosen by the pass command (${basename(argv[0] ?? "")})`,
    };
  const parseProviderModel = other.parseProviderModel;
  if (
    parseProviderModel !== undefined &&
    context.provider !== undefined &&
    parseProviderModel(chosen.model)?.provider !== context.provider
  )
    throw new PassModelUsageError(
      `${chosen.source} must name a model on provider ${context.provider}`,
    );
  return {
    argv:
      flag === undefined && own !== null
        ? [...argv]
        : other.withModel(withoutModel(argv), chosen.model, own?.index ?? null),
    ...chosen,
  };
}

/**
 * The pass command with its model decided (see the module header), from the
 * command as given, the `--pass-model` flag and the configured model.
 */
export function effectivePass(
  argv: readonly string[],
  flag: string | undefined,
  configured: () => PassModel = configuredPassModel,
  codex: () => CodexPassModel = configuredCodexModel,
  resolve: (value: string, where: string, runtime?: string) => PassModel = (
    value,
    where,
    runtime = PASS_RUNTIME,
  ) => resolveModelValue(value, where, readOptionalOverlay, runtime),
  context?: ProviderPassContext,
): EffectivePass {
  const first = argv[0];
  if (first === undefined)
    return { argv: [], model: null, source: "no pass command given" };
  const vendor = passVendor(argv);
  if (vendor === null && flag !== undefined)
    throw new PassModelUsageError(
      `--pass-model applies to a Claude Code pass command or a Codex pass command; '${basename(first)}' chooses its own model`,
    );
  if (vendor === "codex") {
    if (flag === undefined) return codexPass(argv, codex);
    const chosen = resolve(flag, "--pass-model", CODEX_RUNTIME);
    return { argv: withCodexModel(argv, chosen.model), ...chosen };
  }
  if (vendor !== "claude")
    return registeredPass(
      argv,
      flag,
      resolve,
      context ?? { provider: pinnedProvider() },
    );
  const own = modelOption(argv);
  if (flag !== undefined) {
    const chosen = launchedModel(argv, resolve(flag, "--pass-model"));
    const replaced =
      own === null || sameModel(PASS_RUNTIME, own.value, chosen.model)
        ? null
        : own;
    return {
      argv: withModel(argv, chosen.model),
      ...chosen,
      source:
        replaced === null
          ? chosen.source
          : `${chosen.source}, replacing the pass command's --model ${formatDisplayValue(replaced.value)}`,
    };
  }
  if (own !== null) return ownModel(argv, own.value, configured);
  const chosen = launchedModel(argv, configured());
  return { argv: withModel(argv, chosen.model), ...chosen };
}

/**
 * The pass command with its model decided as `effectivePass` decides it,
 * every table read at `stage` (`passStage`): a tier resolves through the
 * stage's row of `routing.stages` where it sets the cell.
 */
export function effectivePassAt(
  argv: readonly string[],
  flag: string | undefined,
  stage: Stage | undefined,
  provider = pinnedProvider(),
  overlay = readOptionalOverlay,
): EffectivePass {
  return effectivePass(
    argv,
    flag,
    () => configuredPassModel(stage, overlay),
    () => configuredCodexModel(overlay, stage),
    (value, where, runtime = PASS_RUNTIME) =>
      resolveModelValue(value, where, overlay, runtime, stage),
    { stage, provider, overlay },
  );
}
