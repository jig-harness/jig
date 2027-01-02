// Scope: what a person sets up on a host before it takes work: the harness it
// expects, the checkouts it works from, and how a worker runs. Every program
// is named by its absolute path.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  isAccountBudgetName,
  isAccountBudgetProvider,
  isTestPostgresMajors,
  type AccountBudget,
} from "@jig/protocol/contract";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../../../plugin/shared/agent-harness/port.ts";
import { familiesOf } from "../../../../plugin/shared/model-families.ts";
import { defaultStateDirectory } from "../enrollment/state.ts";
import type { HarnessRelease } from "./harness.ts";
import type { MemorySettings } from "./memory.ts";
import type { AgentLimits } from "./process.ts";
import { isPausedBy } from "./pause.ts";

const EFFORTS = ["low", "medium", "high", "max"] as const;
type Effort = (typeof EFFORTS)[number];
/** The kinds of agent, each with the models it runs. The model alone tells the
 * harness which program to start. */
const KINDS = {
  claude: /^claude-[a-z0-9.-]{1,64}$/,
  codex: /^(?:gpt-|o[0-9]|codex-)[a-z0-9.-]{0,64}$/,
  antigravity: /^gemini-[a-z0-9.-]{1,64}$/,
  opencode:
    /^[a-z][a-z0-9-]{0,63}\/[A-Za-z0-9._:+-]+(?:\/[A-Za-z0-9._:+-]+)*(?:#[A-Za-z0-9._:+-]+)?$/,
} as const;
/** A provider's own model name for a `claude` runner with a custom `baseUrl`. */
const CUSTOM_CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;
const ANTIGRAVITY_FORBIDDEN_PROCEDURES = new Set([
  "followup",
  "followup.execute",
  "owner.duty",
]);
/** The harness takes no other order for it, so no other work may reach it. */
const ANTIGRAVITY_STAGES = ["pickup", "review", "repair"] as const;
const ANTIGRAVITY_DEFAULT_STAGES = ["pickup", "review"] as const;
const UNSAFE_DIR = /[()*\p{Cc}]/u;
type Kind = keyof typeof KINDS;
const isKind = (value: unknown): value is Kind =>
  typeof value === "string" && Object.hasOwn(KINDS, value);
const MOST_SLOTS = 200;
/** Git has five minutes for a checkout (workspace.ts), and these let all of a
 * host's preparations together write about 3 GiB in them. So two checkouts of
 * 2 GiB at once both run out of time. At 60 it is about 17 GiB. */
const LEAST_MIB_PER_SECOND = 10;
/** More than any disk takes. */
const MOST_MIB_PER_SECOND = 100_000;
export const DEFAULT_INPUT_DAYS = 90;
const MOST_INPUT_DAYS = 3_650;
const STAGES = ["pickup", "repair", "followup", "review"] as const;
const TIERS = ["simple", "standard", "complex"] as const;
export type RunnerStage = (typeof STAGES)[number];
export type RunnerTier = (typeof TIERS)[number];

/** One agent this host may start: which, how, and how many at once. */
export interface Runner extends RunnerQuota {
  readonly name: string;
  readonly kind: Kind;
  readonly model: string;
  readonly effort?: Effort;
  /** The provider's public name for reporting when the endpoint is custom. */
  readonly supplier?: string;
  readonly procedure: string;
  /** How long one attempt may take. */
  readonly minutes: number;
  readonly slots: number;
  readonly stages?: readonly RunnerStage[];
  readonly tiers?: readonly RunnerTier[];
  readonly weight?: number;
  readonly stageCaps?: Readonly<Partial<Record<RunnerStage, number>>>;
  /** The repositories it serves, each one of the host's. Without it, all. */
  readonly repositories?: readonly string[];
  /** The stages it serves in a repository, in place of `stages` there. */
  readonly repositoryStages?: Readonly<Record<string, readonly RunnerStage[]>>;
  /** Where its sign-in is: a private file for Claude Code or OpenCode, and a
   * directory for Codex and Antigravity. Without one, which only Claude Code
   * and Codex may be, or with `execution` alone, it gets the sign-in that the
   * unit names. */
  readonly signIn?: string;
  /** The provider's HTTPS base address for an OpenCode runner or a Claude Code
   * runner targeting an Anthropic-compatible endpoint. */
  readonly baseUrl?: string;
}

export interface GuidanceConfig {
  /** Model family alias to the path of its brief profile. */
  readonly families: Readonly<Record<string, string>>;
  /** Stage to a path, or to the path of each model family's profile. */
  readonly stages: Readonly<
    Record<string, string | Readonly<Record<string, string>>>
  >;
}

export interface HostConfig {
  readonly instance: string;
  readonly state: string;
  /** The one harness this host starts, when it names no installation record. */
  readonly harness?: HarnessRelease | undefined;
  /** The harness's installation record. With it the host starts the release
   * that the record names, whatever `harness` says (release-in-force.ts), and
   * tells the Hub which packages it runs, as a rolling upgrade needs. */
  readonly installation?: string;
  /** A clone for each repository, which nobody else works in. */
  readonly repositories: Readonly<Record<string, string>>;
  /** Package registries that a repository's setup may reach beside the public
   * ones of its package managers, as `host:port`. */
  readonly registries: Readonly<Record<string, readonly string[]>>;
  /** PostgreSQL versions the operator enables for isolated pickup tests. */
  readonly testPostgresMajors?: readonly number[];
  /** Extra guidance a Hub worker gets, by its model family and stage. */
  readonly guidance?: GuidanceConfig;
  /** In the order in which a new attempt takes the first free slot. */
  readonly runners: readonly Runner[];
  /** The most attempts this host holds at once, with those whose agent has
   * ended and whose result is not published yet. */
  readonly limit: number;
  /** The most workspaces this host prepares at once: a preparation checks the
   * commit out and installs its dependencies, which writes much in a short
   * time. The next attempt waits for its turn, a repair round before other
   * work. One when the file says none. */
  readonly preparations?: number;
  /** How fast all preparations of this host together may write, in MiB each
   * second (write-pace.ts). As fast as the disk takes it when the file says
   * none. */
  readonly preparationMiBPerSecond?: number;
  /** For how many days the input of a failed run is kept beside its cause. */
  readonly failureInputDays?: number;
  /** Without it the host's memory limits nothing. */
  readonly memory?: MemorySettings;
  /** Without it nothing limits one agent but the unit. */
  readonly agentLimits?: AgentLimits;
  readonly git: string;
  readonly gh: string;
  /** Where each attempt gets a directory of its own. */
  readonly attempts: string;
  /** What each agent proposed, until it is published. */
  readonly unpublished: string;
  /** What the owner lets the publisher do (publisher/settings.ts). */
  readonly publisherFile: string;
  /** While this file exists, the host claims nothing. */
  readonly pauseFile: string;
  readonly isPaused: () => boolean;
}

type Fields = Readonly<Record<string, unknown>>;

const invalid = (what: string, cause?: unknown) =>
  new EnrollmentFailure("invalid-arguments", what, cause);

function fields(value: unknown, what: string, allowed?: string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw invalid(`${what} is an object`);
  const unknown =
    allowed && Object.keys(value).find((k) => !allowed.includes(k));
  if (unknown) throw invalid(`${what} has an unknown field, ${unknown}`);
  return value as Fields;
}

function text(from: Fields, name: string, form: RegExp, what: string): string {
  const value = from[name];
  if (typeof value !== "string" || !form.test(value))
    throw invalid(`"${name}" is ${what}`);
  return value;
}

function path(from: Fields, name: string): string {
  const value = from[name];
  if (typeof value !== "string" || !isAbsolute(value))
    throw invalid(`"${name}" is an absolute path`);
  return value;
}

/** The family aliases a runner's model can resolve to (`model-families.ts`). */
const KNOWN_FAMILIES: readonly string[] = [CLAUDE_CODE_RUNTIME, CODEX_RUNTIME]
  .flatMap((runtime) => familiesOf(runtime)?.families ?? [])
  .map(({ alias }) => alias);
const GUIDANCE_STAGES = ["pickup", "repair", "followup", "review"] as const;

function readGuidanceProfiles(
  value: unknown,
  where: string,
): Record<string, string> {
  if (value === undefined || value === null) return {};
  const entries = fields(value, where);
  return Object.fromEntries(
    Object.entries(entries).map(([family, raw]) => {
      if (!KNOWN_FAMILIES.includes(family))
        throw invalid(
          `"${where}.${family}" is not a model family (${KNOWN_FAMILIES.join(", ")})`,
        );
      if (typeof raw !== "string" || !isAbsolute(raw))
        throw invalid(`"${where}.${family}" is an absolute path`);
      return [family, raw];
    }),
  );
}

function readGuidance(value: unknown): GuidanceConfig {
  const guidance = fields(value, "guidance", ["families", "stages"]);
  const families = readGuidanceProfiles(guidance.families, "guidance.families");
  const rawStages =
    guidance.stages === undefined || guidance.stages === null
      ? {}
      : fields(guidance.stages, "guidance.stages");
  const stages: Record<string, string | Readonly<Record<string, string>>> = {};
  for (const [stage, entry] of Object.entries(rawStages)) {
    if (!(GUIDANCE_STAGES as readonly string[]).includes(stage))
      throw invalid(
        `"guidance.stages.${stage}" is not a stage (${GUIDANCE_STAGES.join(", ")})`,
      );
    if (typeof entry === "string") {
      if (!isAbsolute(entry))
        throw invalid(`"guidance.stages.${stage}" is an absolute path`);
      stages[stage] = entry;
    } else {
      stages[stage] = readGuidanceProfiles(entry, `guidance.stages.${stage}`);
    }
  }
  return { families, stages };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const DIGEST_TEXT = "a digest, sha256:<hex>";

function readHarness(value: unknown): HarnessRelease {
  const names = ["program", "manifestDigest", "packageDigest"];
  const harness = fields(value, "harness", names);
  return {
    program: path(harness, "program"),
    manifestDigest: text(harness, "manifestDigest", DIGEST, DIGEST_TEXT),
    packageDigest: text(harness, "packageDigest", DIGEST, DIGEST_TEXT),
  };
}

function readRepositories(value: unknown): Record<string, string> {
  const clones = fields(value, "repositories");
  return Object.fromEntries(
    Object.keys(clones).map((slug) => {
      if (!/^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(slug))
        throw invalid("A repository is named owner/name, in lower case");
      return [slug, path(clones, slug)];
    }),
  );
}

const REGISTRY =
  /^(?=.{1,253}(?::|$))[a-z0-9]+(?:[.-]+[a-z0-9]+)*(?::[1-9]\d{0,4})?$/;

/** Whether `host`, a host or `host:port`, is one that `registries` may name. */
export function isRegistry(host: string): boolean {
  return REGISTRY.test(host);
}

function readRegistries(
  value: unknown,
  repositories: Readonly<Record<string, string>>,
): Record<string, readonly string[]> {
  const named = fields(value, "registries", Object.keys(repositories));
  return Object.fromEntries(
    Object.entries(named).map(([slug, hosts]) => {
      if (!Array.isArray(hosts))
        throw invalid(`The registries of ${slug} are a list`);
      return [
        slug,
        hosts.map((host: unknown) => {
          if (typeof host !== "string" || !REGISTRY.test(host))
            throw invalid("A registry is a host in lower case, or host:port");
          const [name, port = "443"] = host.split(":");
          if (Number(port) > 65_535)
            throw invalid("A registry's port is at most 65535");
          return `${name}:${port}`;
        }),
      ];
    }),
  );
}

/** A whole number from `least` to `most`. */
function count(from: Fields, name: string, most: number, least = 1): number {
  const value = from[name];
  if (!Number.isInteger(value) || Number(value) < least || Number(value) > most)
    throw invalid(`"${name}" is a whole number from ${least} to ${most}`);
  return Number(value);
}

const EXECUTION = ["model", "effort", "procedure", "minutes"];

function readExecution(execution: Fields) {
  const effort = EFFORTS.find((name) => name === execution.effort);
  if (execution.effort !== undefined && !effort)
    throw invalid(`"effort" is ${EFFORTS.join(", ")}`);
  return {
    model: text(execution, "model", /^.{1,128}$/, "a model's name"),
    ...(effort ? { effort } : {}),
    procedure: text(
      execution,
      "procedure",
      /^[A-Za-z0-9._:/-]{1,128}$/,
      "a procedure's name",
    ),
    minutes: count(execution, "minutes", 720),
  };
}

function selection<T extends string>(
  value: unknown,
  name: string,
  choices: readonly T[],
): readonly T[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    value.some((entry) => !choices.includes(entry))
  )
    throw invalid(
      `"${name}" is a nonempty list without repeats from ${choices.join(", ")}`,
    );
  return value;
}

/** The repositories a runner names, each one of those the host has. */
function scoped(
  name: string,
  listed: readonly string[],
  scope: readonly string[],
): void {
  const outside = listed.find((repo) => !scope.includes(repo));
  if (outside !== undefined)
    throw invalid(
      `"${name}" names ${outside}, which is not one of the host's "repositories"`,
    );
}

function repositoryRouting(
  runner: Fields,
  served: readonly RunnerStage[],
  scope: readonly string[],
): Pick<Runner, "repositories" | "repositoryStages"> {
  const { repositories, repositoryStages } = runner;
  if (Array.isArray(repositories))
    scoped("repositories", repositories.map(String), scope);
  const listed =
    repositories === undefined
      ? undefined
      : selection(repositories, "repositories", scope);
  const staged =
    repositoryStages === undefined
      ? undefined
      : fields(repositoryStages, "repositoryStages");
  if (staged) {
    scoped("repositoryStages", Object.keys(staged), scope);
    const unserved = Object.keys(staged).find(
      (repo) => listed && !listed.includes(repo),
    );
    if (unserved !== undefined)
      throw invalid(
        `"repositoryStages" names ${unserved}, which the runner's "repositories" leaves out`,
      );
    if (Object.keys(staged).length === 0)
      throw invalid('"repositoryStages" names at least one repository');
  }
  return {
    ...(listed === undefined ? {} : { repositories: listed }),
    ...(staged === undefined
      ? {}
      : {
          repositoryStages: Object.fromEntries(
            Object.entries(staged).map(([repo, stages]) => [
              repo,
              selection(stages, "repositoryStages", served),
            ]),
          ),
        }),
  };
}

function routingOf(
  runner: Fields,
  kind: Kind,
  slots: number,
  scope: readonly string[],
): Pick<
  Runner,
  | "stages"
  | "tiers"
  | "weight"
  | "stageCaps"
  | "repositories"
  | "repositoryStages"
> {
  const served = kind === "antigravity" ? ANTIGRAVITY_STAGES : STAGES;
  const {
    stages = kind === "antigravity" ? ANTIGRAVITY_DEFAULT_STAGES : undefined,
    tiers,
    weight,
    stageCaps,
  } = runner;
  const caps =
    stageCaps === undefined
      ? undefined
      : fields(stageCaps, "stageCaps", [...STAGES]);
  if (
    weight !== undefined &&
    (!Number.isSafeInteger(weight) || Number(weight) < 0)
  )
    throw invalid('"weight" is a nonnegative whole number');
  return {
    ...(stages === undefined
      ? {}
      : { stages: selection(stages, "stages", served) }),
    ...(tiers === undefined ? {} : { tiers: selection(tiers, "tiers", TIERS) }),
    ...(weight === undefined ? {} : { weight: Number(weight) }),
    ...(caps === undefined
      ? {}
      : {
          stageCaps: Object.fromEntries(
            Object.keys(caps).map((stage) => [
              stage,
              count(caps, stage, slots),
            ]),
          ),
        }),
    ...repositoryRouting(runner, served, scope),
  };
}

function checkAntigravity(procedure: string, signIn?: string) {
  if (ANTIGRAVITY_FORBIDDEN_PROCEDURES.has(procedure))
    throw invalid(
      `"procedure" (${procedure}) is not supported by antigravity; use pickup, review or repair`,
    );
  if (signIn === undefined) return;
  if (
    signIn !== signIn.trim() ||
    signIn.endsWith("/") ||
    signIn.split("/").includes("..") ||
    UNSAFE_DIR.test(signIn) ||
    resolve(signIn) === homedir()
  )
    throw invalid(
      '"signIn" for antigravity must be a private directory of the hub, not the person\'s home',
    );
}

const hasUnsafeUrlChars = (raw: string): boolean =>
  [...raw].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f || ch === "\\";
  });

function checkBaseUrlPath(raw: string): void {
  const written = /^https:\/\/([^/?#\\]+)(\/[^?#\\]*)?$/i.exec(raw);
  const host = written?.[1] ?? "";
  if (written === null || host.startsWith("@") || host.startsWith(":@"))
    throw invalid('"baseUrl" is not a plain https URL');
  const pathname = written[2] ?? "";
  const hasDot = pathname
    .split("/")
    .some((part) => part === "." || part === "..");
  if (pathname.includes("%") || hasDot)
    throw invalid('"baseUrl" must not carry percent escapes or dot segments');
}

function isPrivateIpv4(host: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!parts) return false;
  const [a = 0, b = 0] = parts.slice(1).map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

function isInternalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  if (lower.startsWith("[") && lower.endsWith("]")) {
    const inner = lower.slice(1, -1);
    return (
      inner === "::1" ||
      inner === "::" ||
      /^fe[89ab][0-9a-f]:/.test(inner) ||
      inner.startsWith("fc") ||
      inner.startsWith("fd") ||
      inner.startsWith("::ffff:")
    );
  }
  return isPrivateIpv4(lower);
}

function readBaseUrl(from: Fields): string {
  const raw = from.baseUrl;
  if (typeof raw !== "string" || raw === "" || raw !== raw.trim())
    throw invalid('"baseUrl" is a plain https address');
  if (hasUnsafeUrlChars(raw) || !URL.canParse(raw))
    throw invalid('"baseUrl" is not a valid URL');
  const url = new URL(raw);
  if (url.protocol !== "https:")
    throw invalid('"baseUrl" must be an https address');
  if (isInternalHost(url.hostname))
    throw invalid('"baseUrl" must not target a loopback or private address');
  if (url.username !== "" || url.password !== "")
    throw invalid('"baseUrl" must not carry credentials');
  if (url.search !== "" || url.hash !== "" || /[?#]/.test(raw))
    throw invalid('"baseUrl" must not carry a query or fragment');
  checkBaseUrlPath(raw);
  return from.kind === "opencode" ? url.href.replace(/\/+$/, "") : raw;
}

function readRunner(value: unknown, scope: readonly string[]): Runner {
  const allowed = [
    "name",
    "kind",
    "slots",
    "signIn",
    "baseUrl",
    "stages",
    "tiers",
    "weight",
    "stageCaps",
    "repositories",
    "repositoryStages",
    ...EXECUTION,
  ];
  const runner = fields(value, "A runner", allowed);
  const { kind } = runner;
  if (!isKind(kind))
    throw invalid(`"kind" is ${Object.keys(KINDS).join(", ")}`);
  const execution = readExecution(runner);
  const supportsBaseUrl = kind === "opencode" || kind === "claude";
  if (!supportsBaseUrl && runner.baseUrl !== undefined)
    throw invalid(`"baseUrl" is not supported for ${kind}`);
  const baseUrl =
    kind === "opencode" || runner.baseUrl !== undefined
      ? readBaseUrl(runner)
      : undefined;
  const modelPattern =
    kind === "claude" && baseUrl !== undefined
      ? CUSTOM_CLAUDE_MODEL
      : KINDS[kind];
  if (!modelPattern.test(execution.model))
    throw invalid(`"model" (${execution.model}) is not a model of ${kind}`);
  const requiresSignIn =
    kind === "opencode" || kind === "antigravity" || baseUrl !== undefined;
  const signIn =
    requiresSignIn || runner.signIn !== undefined
      ? path(runner, "signIn")
      : undefined;
  if (kind === "antigravity") checkAntigravity(execution.procedure, signIn);
  const slots = count(runner, "slots", MOST_SLOTS);
  return {
    name: text(
      runner,
      "name",
      /^[a-z0-9][a-z0-9-]{0,31}$/,
      "a runner's name, in lower case",
    ),
    kind,
    slots,
    ...routingOf(runner, kind, slots, scope),
    ...execution,
    ...(signIn === undefined ? {} : { signIn }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
  };
}

const EXECUTION_KINDS = ["codex", "antigravity", "opencode"] as const;

/** The runners and the limit. `execution` alone is one slot, choosing the kind
 * from its model. */
function readRunners(
  config: Fields,
  scope: readonly string[],
): Pick<HostConfig, "runners" | "limit"> {
  const { execution, runners: listed, limit } = config;
  if (listed === undefined) {
    if (limit !== undefined) throw invalid('"limit" belongs to "runners"');
    const only = readExecution(fields(execution, "execution", EXECUTION));
    const kind: Kind =
      EXECUTION_KINDS.find((candidate) => KINDS[candidate].test(only.model)) ??
      "claude";
    if (kind === "antigravity") checkAntigravity(only.procedure);
    return {
      runners: [
        {
          name: kind,
          kind,
          slots: 1,
          ...routingOf({}, kind, 1, scope),
          ...only,
        },
      ],
      limit: 1,
    };
  }
  if (execution !== undefined)
    throw invalid('Name "execution" or "runners", and not both');
  if (!Array.isArray(listed) || listed.length === 0)
    throw invalid('"runners" is a list of at least one runner');
  const runners = listed.map((runner) => readRunnerWithQuota(runner, scope));
  if (new Set(runners.map(({ name }) => name)).size !== runners.length)
    throw invalid("Two runners have the same name");
  if (runners.every(({ weight }) => weight === 0))
    throw invalid('Give at least one runner a "weight" above 0');
  const sum = runners.reduce((all, { slots }) => all + slots, 0);
  if (sum > MOST_SLOTS)
    throw invalid(`The runners have more than ${MOST_SLOTS} slots together`);
  return {
    runners,
    limit: limit === undefined ? sum : count(config, "limit", MOST_SLOTS),
  };
}

/** At most 1 TiB, in MiB. */
const MOST_MIB = 1_048_576;

function readMemorySettings(value: unknown): MemorySettings {
  const memory = fields(value, "memory", ["perAgentMiB", "keepFreeMiB"]);
  const { keepFreeMiB = 0 } = memory;
  if (
    !Number.isInteger(keepFreeMiB) ||
    Number(keepFreeMiB) < 0 ||
    Number(keepFreeMiB) > MOST_MIB
  )
    throw invalid(`"keepFreeMiB" is a whole number from 0 to ${MOST_MIB}`);
  return {
    perAgentMiB: count(memory, "perAgentMiB", MOST_MIB),
    keepFreeMiB: Number(keepFreeMiB),
  };
}

function readAgentLimits(value: unknown): AgentLimits {
  const limits = fields(value, "agentLimits", [
    "memoryMiB",
    "tasks",
    "cpuCores",
  ]);
  const { memoryMiB, tasks, cpuCores } = limits;
  if (memoryMiB === undefined && tasks === undefined && cpuCores === undefined)
    throw invalid(
      '"agentLimits" needs at least one of "memoryMiB", "tasks", "cpuCores"',
    );
  if (
    cpuCores !== undefined &&
    (typeof cpuCores !== "number" ||
      !Number.isFinite(cpuCores) ||
      cpuCores < 0.01 ||
      cpuCores > 1024)
  )
    throw invalid('"cpuCores" is a number from 0.01 to 1024');
  return {
    ...(cpuCores === undefined ? {} : { cpuCores }),
    ...(memoryMiB === undefined
      ? {}
      : { memoryMiB: count(limits, "memoryMiB", MOST_MIB) }),
    ...(tasks === undefined ? {} : { tasks: count(limits, "tasks", 1 << 20) }),
  };
}

export function parseHostConfig(value: unknown): HostConfig {
  const config = fields(value, "The configuration", [
    "instance",
    "state",
    "harness",
    "installation",
    "repositories",
    "registries",
    "testPostgresMajors",
    "guidance",
    "execution",
    "runners",
    "limit",
    "preparations",
    "preparationMiBPerSecond",
    "failureInputDays",
    "memory",
    "agentLimits",
    "git",
    "gh",
  ]);
  const instance = text(
    config,
    "instance",
    /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/,
    "the hub's instance ID",
  );
  const state =
    config.state === undefined
      ? defaultStateDirectory()
      : path(config, "state");
  const repositories = readRepositories(config.repositories);
  const pauseFile = join(state, `${instance}.paused`);
  const { testPostgresMajors } = config;
  if (
    testPostgresMajors !== undefined &&
    !isTestPostgresMajors(testPostgresMajors)
  )
    throw invalid(
      '"testPostgresMajors" must list distinct PostgreSQL major versions from 10 to 99',
    );
  return {
    instance,
    state,
    ...(config.harness === undefined && config.installation !== undefined
      ? {}
      : { harness: readHarness(config.harness) }),
    ...(config.installation === undefined
      ? {}
      : { installation: path(config, "installation") }),
    repositories,
    registries: readRegistries(config.registries ?? {}, repositories),
    ...(testPostgresMajors === undefined ? {} : { testPostgresMajors }),
    ...(config.guidance === undefined
      ? {}
      : { guidance: readGuidance(config.guidance) }),
    ...readRunners(config, Object.keys(repositories)),
    preparations:
      config.preparations === undefined
        ? 1
        : count(config, "preparations", MOST_SLOTS),
    ...(config.preparationMiBPerSecond === undefined
      ? {}
      : {
          preparationMiBPerSecond: count(
            config,
            "preparationMiBPerSecond",
            MOST_MIB_PER_SECOND,
            LEAST_MIB_PER_SECOND,
          ),
        }),
    failureInputDays:
      config.failureInputDays === undefined
        ? DEFAULT_INPUT_DAYS
        : count(config, "failureInputDays", MOST_INPUT_DAYS),
    ...(config.memory === undefined
      ? {}
      : { memory: readMemorySettings(config.memory) }),
    ...(config.agentLimits === undefined
      ? {}
      : { agentLimits: readAgentLimits(config.agentLimits) }),
    git: path(config, "git"),
    gh: path(config, "gh"),
    attempts: join(state, "attempts"),
    unpublished: join(state, "unpublished"),
    publisherFile: join(state, "publisher.json"),
    pauseFile,
    isPaused: () => isPausedBy(pauseFile),
  };
}

export function readHostConfig(file: string): HostConfig {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw invalid("The configuration file cannot be read", error);
  }
  return parseHostConfig(value);
}

const QUOTA_WINDOWS = ["short", "weekly"] as const;
type QuotaWindow = (typeof QUOTA_WINDOWS)[number];

interface RunnerQuota {
  /** A full Claude login for quota reads, kept outside every agent mount. */
  readonly quotaSource?: string;
  readonly account?: Pick<AccountBudget, "name" | "provider" | "shared">;
  /** The account is paid by use. The Hub must have a spend cap for it. */
  readonly metered?: true;
  readonly reserve?: Readonly<Partial<Record<QuotaWindow, number>>>;
}

function quotaOf(runner: Fields, kind: Kind): RunnerQuota {
  if (
    runner.quotaSource !== undefined &&
    (kind !== "claude" || runner.baseUrl !== undefined)
  )
    throw invalid('"quotaSource" is a full Claude sign-in directory');
  const reserve =
    runner.reserve === undefined
      ? undefined
      : fields(runner.reserve, "reserve", [...QUOTA_WINDOWS]);
  if (
    reserve &&
    Object.values(reserve).some(
      (value) =>
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value < 0 ||
        value > 100,
    )
  )
    throw invalid('"reserve" percentages are between 0 and 100');
  return {
    ...(runner.quotaSource === undefined
      ? {}
      : { quotaSource: path(runner, "quotaSource") }),
    ...(reserve === undefined ? {} : { reserve }),
  };
}

function publicAccount(value: unknown): NonNullable<Runner["account"]> {
  const {
    name,
    provider,
    shared = false,
  } = fields(value, "account", ["name", "provider", "shared"]);
  if (
    !isAccountBudgetName(name) ||
    !isAccountBudgetProvider(provider) ||
    typeof shared !== "boolean"
  )
    throw invalid(
      'An "account" needs a public name, a provider and an optional shared flag',
    );
  return { name, provider, shared };
}

function readRunnerWithQuota(value: unknown, scope: readonly string[]): Runner {
  const { account, metered, quotaSource, reserve, supplier, ...execution } =
    fields(value, "A runner");
  if (metered !== undefined && typeof metered !== "boolean")
    throw invalid('"metered" is true or false');
  if (metered && account === undefined)
    throw invalid('A "metered" runner needs the public "account" it bills');
  const runner = readRunner(execution, scope);
  return {
    ...runner,
    ...quotaOf({ ...execution, quotaSource, reserve }, runner.kind),
    ...(supplier === undefined
      ? {}
      : {
          supplier: text(
            { supplier },
            "supplier",
            /^[a-z][a-z0-9-]{0,63}$/,
            "a supplier name",
          ),
        }),
    ...(account === undefined ? {} : { account: publicAccount(account) }),
    ...(metered ? { metered } : {}),
  };
}
