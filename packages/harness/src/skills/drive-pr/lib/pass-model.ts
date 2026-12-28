/**
 * The model a drive's passes run on.
 *
 * A pass is one round's agent process. When it is Claude Code's CLI
 * (`claude`, a documented pass command), the driver decides its model, in
 * this order:
 *
 *   1. `--pass-model` on `drive.ts`, for one run: it replaces the pass
 *      command's own `--model`, or is added after `claude`;
 *   2. the pass command's own `--model`, kept as written. Where it names
 *      the same model as the configuration's, the command runs on the
 *      resolved model id and the log names the setting; an own `--model`
 *      that names no model (empty, or not one word) is reported as none;
 *   3. `drive.pass_model`, else the stage's standard cell, else `sonnet`,
 *      added after `claude`.
 *
 * A compatible subscription Claude Code client takes the catalog model id
 * for Jig's own defaults (`claude-sonnet-5-5` for `sonnet`), so a client
 * update cannot move a route to a model nobody measured; an alias-only
 * launcher keeps the family alias. A pinned model id passes as written,
 * and a provider account's pin or custom endpoint keeps its spelling. Two
 * model names are compared as models by `sameModel`, so an alias and the
 * catalog id it names count as one selection and different releases stay
 * different (`claude-opus-5-5` and `claude-opus-5-6`).
 *
 * CI repair can use a configured role. A provider pin is kept as written
 * for harnesses whose model names carry no provider. On a declared
 * context window, matching the role's model permits reusing the command,
 * including its exact model argument. A provider-qualified harness also
 * validates the role against the account. The trusted routing table is
 * validated even when the pass command's model takes precedence.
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
  familyOf,
  runtimeModel,
  sameModel,
} from "../../../../../../plugin/shared/model-families.ts";
import {
  claudeModelIds,
  claudeProviderRouted,
} from "../../../../../../plugin/shared/agent-harness/claude-code.ts";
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
}

/** A `--pass-model` value the driver cannot use: a usage error (exit 2). */
export class PassModelUsageError extends Error {}

/**
 * Codex's CLI takes the catalog ID, and a compatible Claude Code CLI takes
 * the catalog ID for Jig's own defaults; an alias-only launcher keeps the
 * spelling it has.
 */
function modelForPass(runtime: string, value: string, modelIds = true): string {
  return runtimeModel(runtime, value, modelIds);
}

/**
 * The model `value` names: a complexity tier resolved through the selected
 * runtime's `routing.models` row, anything else as written, each given as
 * the spelling the runtime takes for it.
 * `where` names the value's origin in the source and in errors.
 */
export function resolveModelValue(
  value: string,
  where: string,
  overlay: () => Record<string, unknown> = readOptionalOverlay,
  runtime = PASS_RUNTIME,
  stage?: Stage,
  modelIds = true,
): PassModel {
  if (!PASS_MODEL_PATTERN.test(value))
    throw new PassModelUsageError(
      `${where} must be one word naming a model, a Claude Code alias or a complexity tier (got ${formatDisplayValue(value)})`,
    );
  const tier = tierNamed(value);
  if (tier === undefined) {
    const model = modelForPass(runtime, value, modelIds);
    return {
      model,
      source: model === value ? where : `${where}: the model ${value} names`,
    };
  }
  const cell = routingModelCell(overlay(), runtime, tier, stage);
  if (cell === undefined)
    throw new RoutingError(
      `${where} names the ${tier} tier, but routing.models has no ${runtime} row to resolve it through`,
    );
  const named =
    value === tier ? `the ${tier} tier` : `the ${tier} tier (${value})`;
  const model = modelForPass(runtime, cell.model, modelIds);
  return {
    model,
    source: `${where}: ${named}, ${cell.source}${model === cell.model ? "" : ` (${cell.model})`}`,
  };
}

/**
 * The model the configuration asks for: `drive.pass_model`, a tier resolved
 * at `stage`; else, at a stage whose row of `routing.stages` sets the
 * standard tier's model, that model; else the `sonnet` alias.
 */
export function configuredPassModel(
  stage?: Stage,
  overlay: () => Record<string, unknown> = readOptionalOverlay,
  setting: () => string | undefined = passModelSetting,
  modelIds = true,
): PassModel {
  const value = setting();
  if (value !== undefined)
    return resolveModelValue(
      value,
      "drive.pass_model",
      overlay,
      PASS_RUNTIME,
      stage,
      modelIds,
    );
  const own = stageCell(overlay, PASS_RUNTIME, stage);
  if (own !== undefined) {
    const model = modelForPass(PASS_RUNTIME, own.model, modelIds);
    return {
      model,
      source: `${own.source}; drive.pass_model is not set${model === own.model ? "" : ` (${own.model})`}`,
    };
  }
  return {
    model: modelForPass(PASS_RUNTIME, DEFAULT_PASS_MODEL, modelIds),
    source: "the default; drive.pass_model is not set",
  };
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
  const model = modelForPass(CODEX_RUNTIME, cell.model);
  return {
    model,
    source: `${cell.source}${model === cell.model ? "" : ` (${cell.model})`}`,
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
 * Whether the environment declares a context window for `harness`'s model.
 * `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is Claude Code's own setting: a pass of
 * another harness can inherit it from the session that started the drive, and
 * it says nothing of that pass's model.
 */
function declaresContextWindow(harness: AgentHarness | null): boolean {
  return (
    harness?.runtime === PASS_RUNTIME &&
    process.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS !== undefined
  );
}

/**
 * Enforce a declared context window on a Claude Code pass. When a provider
 * account or `JIG_PROVIDER_MODEL` is active, the pass model must match
 * `JIG_PROVIDER_MODEL` as written (provider aliases have the provider's
 * meaning). Otherwise, `--pass-model` cannot replace the pass command's own
 * model with a different one while a context window is declared.
 */
function assertContextWindow(
  harness: AgentHarness | null,
  model: string | null | undefined,
  provider: string | undefined,
  override?: { flag: string | undefined; own: string | undefined },
): void {
  if (!declaresContextWindow(harness)) return;
  const declared = process.env[PROVIDER_MODEL_VARIABLE];
  if (provider !== undefined || declared !== undefined) {
    if (declared !== model)
      throw new RoutingError(
        `the pass command's model cannot be kept with a declared context window unless ${PROVIDER_MODEL_VARIABLE} names the same model`,
      );
    return;
  }
  if (override?.flag !== undefined && !sameNamedModel(override.own, model))
    throw new RoutingError(
      "--pass-model cannot replace the model of a pass with a declared context window",
    );
}

/** Whether both name a Claude Code model, and the same one. */
function sameNamedModel(
  own: string | undefined,
  model: string | null | undefined,
): boolean {
  return (
    own !== undefined &&
    typeof model === "string" &&
    sameModel(PASS_RUNTIME, own, model)
  );
}

/** Keep a command model pinned when a provider route is possible. */
function keepProviderPin(
  harness: AgentHarness,
  model: string | undefined,
  provider: string | undefined,
  argv: readonly string[],
): boolean {
  const possibleClaudeProvider =
    harness.runtime === PASS_RUNTIME &&
    claudeProviderRouted(process.env, process.cwd(), argv);
  if (
    model === undefined ||
    !PASS_MODEL_PATTERN.test(model) ||
    harness.parseProviderModel !== undefined ||
    (provider === undefined && !possibleClaudeProvider)
  )
    return false;

  console.error(
    `  CI repair pass model: ${model} (the pass command's own model, kept for the account's route).`,
  );
  return true;
}

/**
 * Apply an explicit CI-repair role to a registered pass command.
 * `commandNamesModel` identifies a model in the original command before
 * the driver fills in a default. A profiled account with a declared
 * context window requires the command model to match the profile's model,
 * including when `--pass-model` (`passModelOverride`) keeps the pass model.
 */
export function ciRepairPassModel(
  argv: string[],
  overlay = readOptionalOverlay,
  stage?: Stage,
  provider = pinnedProvider(),
  commandNamesModel = true,
  modelIds = provider === undefined,
  passModelOverride = false,
): string[] {
  const harness = harnessOfProgram(argv[0]);
  if (harness === null) return argv;
  const own = modelOption(argv);
  assertContextWindow(harness, own?.value, provider);
  if (passModelOverride) return argv;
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
  // The dispatcher pins the account's model in argv. A custom Claude
  // endpoint or provider can also be selected outside a profiled account, in
  // the environment or in the account's or checkout's settings.
  if (commandNamesModel && keepProviderPin(harness, own?.value, provider, argv))
    return argv;
  if (cell === undefined) return argv;
  const model = modelForPass(harness.runtime, cell.model, modelIds);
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
  if (declaresContextWindow(harness)) {
    if (pinned === undefined || !sameModel(harness.runtime, pinned, model))
      throw new RoutingError(
        `${cell.field} cannot replace the model of a pass with a declared context window`,
      );
    console.error(
      `  CI repair pass model: ${pinned} (kept with the declared context window).`,
    );
    return argv;
  }
  console.error(`  CI repair pass model: ${model} (${cell.source}).`);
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

/**
 * A pass command's own `--model`: the model it names, with the setting it
 * came from when the configuration resolves to the same model; none when the
 * value names no model.
 */
function ownModel(
  argv: readonly string[],
  value: string,
  configured: () => PassModel,
  modelIds = true,
): EffectivePass {
  if (!PASS_MODEL_PATTERN.test(value))
    return {
      argv: [...argv],
      model: null,
      source: `the pass command's own --model ${formatDisplayValue(value)}, which names no model`,
    };
  const config = configuredOrNull(configured);
  if (
    config !== null &&
    (value === config.model ||
      (modelIds && sameModel(PASS_RUNTIME, value, config.model)))
  ) {
    const resolved = modelForPass(PASS_RUNTIME, config.model, modelIds);
    // An explicit model id stays as written: an alias in its place lets the
    // launcher or provider pick another release.
    const model =
      familyOf(PASS_RUNTIME, resolved) !== undefined &&
      familyOf(PASS_RUNTIME, value) === undefined
        ? value
        : resolved;
    return {
      argv: model === value ? [...argv] : withModel(argv, model),
      model,
      source: `${config.source}, as the pass command's --model`,
    };
  }
  return {
    argv: [...argv],
    model: value,
    source: "the pass command's own --model",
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
        config !== null &&
        config.model !== null &&
        sameModel(CODEX_RUNTIME, own.value, config.model)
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
  modelIds?: boolean | undefined;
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
      return { model: cell.model, source: cell.source };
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

/** A Claude Code pass on the `--pass-model` choice, naming the own `--model` it replaces. */
function flaggedPass(
  argv: readonly string[],
  own: string | undefined,
  chosen: PassModel,
): EffectivePass {
  const replaces =
    own !== undefined && !sameModel(PASS_RUNTIME, own, chosen.model);
  return {
    argv: withModel(argv, chosen.model),
    model: chosen.model,
    source: replaces
      ? `${chosen.source}, replacing the pass command's --model ${formatDisplayValue(own)}`
      : chosen.source,
  };
}

/** The model readers `effectivePass` uses where its caller gives none. */
function passReaders(
  context: ProviderPassContext | undefined,
  configured: (() => PassModel) | undefined,
  resolve:
    | ((value: string, where: string, runtime?: string) => PassModel)
    | undefined,
) {
  const modelIds = context?.modelIds ?? true;
  const overlay = context?.overlay ?? readOptionalOverlay;
  return {
    modelIds,
    choose:
      configured ??
      (() =>
        configuredPassModel(
          context?.stage,
          overlay,
          passModelSetting,
          modelIds,
        )),
    chooseValue:
      resolve ??
      ((value: string, where: string, runtime = PASS_RUNTIME) =>
        resolveModelValue(
          value,
          where,
          overlay,
          runtime,
          context?.stage,
          modelIds,
        )),
  };
}

/**
 * The pass command with its model decided (see the module header), from the
 * command as given, the `--pass-model` flag and the configured model.
 */
export function effectivePass(
  argv: readonly string[],
  flag: string | undefined,
  configured?: () => PassModel,
  codex?: () => CodexPassModel,
  resolve?: (value: string, where: string, runtime?: string) => PassModel,
  context?: ProviderPassContext,
): EffectivePass {
  const { modelIds, choose, chooseValue } = passReaders(
    context,
    configured,
    resolve,
  );
  const chooseCodex = codex ?? configuredCodexModel;
  const first = argv[0];
  if (first === undefined)
    return { argv: [], model: null, source: "no pass command given" };
  const vendor = passVendor(argv);
  if (vendor === null && flag !== undefined)
    throw new PassModelUsageError(
      `--pass-model applies to a Claude Code pass command or a Codex pass command; '${basename(first)}' chooses its own model`,
    );
  if (vendor === "codex") {
    if (flag === undefined) return codexPass(argv, chooseCodex);
    const chosen = chooseValue(flag, "--pass-model", CODEX_RUNTIME);
    return { argv: withCodexModel(argv, chosen.model), ...chosen };
  }
  if (vendor !== "claude")
    return registeredPass(
      argv,
      flag,
      chooseValue,
      context ?? { provider: pinnedProvider() },
    );
  const own = modelOption(argv);
  if (flag !== undefined)
    return flaggedPass(argv, own?.value, chooseValue(flag, "--pass-model"));
  if (own !== null) return ownModel(argv, own.value, choose, modelIds);
  const chosen = choose();
  return {
    argv: withModel(argv, chosen.model),
    model: chosen.model,
    source: chosen.source,
  };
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
  modelIds = provider === undefined
    ? claudeModelIds(argv[0], process.env, process.cwd(), argv)
    : false,
): EffectivePass {
  const pass = effectivePass(
    argv,
    flag,
    () => configuredPassModel(stage, overlay, passModelSetting, modelIds),
    () => configuredCodexModel(overlay, stage),
    (value, where, runtime = PASS_RUNTIME) =>
      resolveModelValue(value, where, overlay, runtime, stage, modelIds),
    { stage, provider, overlay, modelIds },
  );
  assertContextWindow(harnessOfProgram(argv[0]), pass.model, provider, {
    flag,
    own: modelOption(argv)?.value,
  });
  return pass;
}
