// Scope: what a person sets up on a host before it takes work: the harness it
// expects, the checkouts it works from, and how a worker runs. Every program
// is named by its absolute path.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { EnrollmentFailure } from "@jig/protocol/enrollment-failure";
import { defaultStateDirectory } from "../enrollment/state.ts";
import type { HarnessRelease } from "./harness.ts";

const EFFORTS = ["low", "medium", "high", "max"] as const;
type Effort = (typeof EFFORTS)[number];
/** The kinds of agent, each with the models it runs. The model alone tells the
 * harness which program to start. */
const KINDS = {
  claude: /^claude-[a-z0-9.-]{1,64}$/,
  codex: /^(?:gpt-|o[0-9]|codex-)[a-z0-9.-]{0,64}$/,
} as const;
type Kind = keyof typeof KINDS;
const isKind = (value: unknown): value is Kind =>
  typeof value === "string" && Object.hasOwn(KINDS, value);
const MOST_SLOTS = 200;

/** One agent this host may start: which, how, and how many at once. */
export interface Runner extends RunnerQuota {
  readonly name: string;
  readonly kind: Kind;
  readonly model: string;
  readonly effort?: Effort;
  readonly procedure: string;
  /** How long one attempt may take. */
  readonly minutes: number;
  readonly slots: number;
  /** Where its sign-in is: a private file for Claude Code, and a directory for
   * Codex. Without one, either gets the sign-in that the unit names. */
  readonly signIn?: string;
}

export interface HostConfig {
  readonly instance: string;
  readonly state: string;
  readonly harness: HarnessRelease;
  /** A clone for each repository, which nobody else works in. */
  readonly repositories: Readonly<Record<string, string>>;
  /** Package registries that a repository's setup may reach beside the public
   * ones of its package managers, as `host:port`. */
  readonly registries: Readonly<Record<string, readonly string[]>>;
  /** In the order in which a new attempt takes the first free slot. */
  readonly runners: readonly Runner[];
  /** The most attempts this host holds at once, with those whose agent has
   * ended and whose result is not published yet. */
  readonly limit: number;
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

/** A whole number from 1 to `most`. */
function count(from: Fields, name: string, most: number): number {
  const value = from[name];
  if (!Number.isInteger(value) || Number(value) < 1 || Number(value) > most)
    throw invalid(`"${name}" is a whole number from 1 to ${most}`);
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

function readRunner(value: unknown): Runner {
  const allowed = ["name", "kind", "slots", "signIn", ...EXECUTION];
  const runner = fields(value, "A runner", allowed);
  const { kind } = runner;
  if (!isKind(kind))
    throw invalid(`"kind" is ${Object.keys(KINDS).join(" or ")}`);
  const execution = readExecution(runner);
  if (!KINDS[kind].test(execution.model))
    throw invalid(`${execution.model} is not a model of ${kind}`);
  return {
    name: text(
      runner,
      "name",
      /^[a-z0-9][a-z0-9-]{0,31}$/,
      "a runner's name, in lower case",
    ),
    kind,
    slots: count(runner, "slots", MOST_SLOTS),
    ...execution,
    ...(runner.signIn === undefined ? {} : { signIn: path(runner, "signIn") }),
  };
}

/** The runners and the limit. `execution` alone is one slot, on Codex for a
 * model of Codex and else on Claude Code. */
function readRunners(config: Fields): Pick<HostConfig, "runners" | "limit"> {
  const { execution, runners: listed, limit } = config;
  if (listed === undefined) {
    if (limit !== undefined) throw invalid('"limit" belongs to "runners"');
    const only = readExecution(fields(execution, "execution", EXECUTION));
    const kind = KINDS.codex.test(only.model) ? "codex" : "claude";
    return {
      runners: [{ name: kind, kind, slots: 1, ...only }],
      limit: 1,
    };
  }
  if (execution !== undefined)
    throw invalid('Name "execution" or "runners", and not both');
  if (!Array.isArray(listed) || listed.length === 0)
    throw invalid('"runners" is a list of at least one runner');
  const runners = listed.map(readRunnerWithQuota);
  if (new Set(runners.map(({ name }) => name)).size !== runners.length)
    throw invalid("Two runners have the same name");
  const sum = runners.reduce((all, { slots }) => all + slots, 0);
  if (sum > MOST_SLOTS)
    throw invalid(`The runners have more than ${MOST_SLOTS} slots together`);
  return {
    runners,
    limit: limit === undefined ? sum : count(config, "limit", MOST_SLOTS),
  };
}

export function parseHostConfig(value: unknown): HostConfig {
  const config = fields(value, "The configuration", [
    "instance",
    "state",
    "harness",
    "repositories",
    "registries",
    "execution",
    "runners",
    "limit",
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
  return {
    instance,
    state,
    harness: readHarness(config.harness),
    repositories,
    registries: readRegistries(config.registries ?? {}, repositories),
    ...readRunners(config),
    git: path(config, "git"),
    gh: path(config, "gh"),
    attempts: join(state, "attempts"),
    unpublished: join(state, "unpublished"),
    publisherFile: join(state, "publisher.json"),
    pauseFile,
    isPaused: () => existsSync(pauseFile),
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
export type QuotaWindow = (typeof QUOTA_WINDOWS)[number];

interface RunnerQuota {
  /** A full Claude login for quota reads, kept outside every agent mount. */
  readonly quotaSource?: string;
  readonly reserve?: Readonly<Partial<Record<QuotaWindow, number>>>;
}

function quotaOf(runner: Fields, kind: Kind): RunnerQuota {
  if (runner.quotaSource !== undefined && kind !== "claude")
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

function readRunnerWithQuota(value: unknown): Runner {
  const { quotaSource, reserve, ...execution } = fields(value, "A runner");
  const runner = readRunner(execution);
  return { ...runner, ...quotaOf({ quotaSource, reserve }, runner.kind) };
}
