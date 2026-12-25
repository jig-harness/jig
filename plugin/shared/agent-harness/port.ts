/**
 * The agent-harness interface
 * ([ADR-0026](../../../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)):
 * what Jig asks of the program that runs a model as an agent. Claude Code,
 * Codex and OpenCode implement it (`claude-code.ts`, `codex.ts`,
 * `opencode.ts`), and the registry (`index.ts`) lists them. Antigravity
 * supplies running-session discovery here and launches through the
 * standalone harness. Code outside this directory holds a harness
 * through the interface and names none by value.
 *
 * Each operation is a function from facts the caller holds to a value or an
 * `Outcome`. An operation no caller needs yet answers through
 * `capabilities` that the harness does not supply it, and its function
 * returns a `not-supplied` failure.
 *
 * Code in this directory imports no skill (`plugin/shared` never does). A
 * reader whose code lives in a skill is named here by its key and resolved
 * where it lives: the wall reader by `wallReader`, which names the quota
 * adapter in drive-pr's quota registry; the directory walk a transcript
 * search uses is the caller's to pass.
 */
import type { Dirent } from "node:fs";
import type { Outcome } from "../outcome.ts";
import type { TokenAnatomy } from "./token-anatomy.ts";

/**
 * A registered harness's name: the value an account's `vendor` and a launch
 * record's `vendor` hold, and the name `run.ts identity <name>` takes.
 */
export type HarnessName = string;

/**
 * The runtimes Claude Code and Codex identify their own sessions' records by,
 * as the registry's `harnessOfRuntime` reads them: the value each
 * implementation's `runtime` field carries. A caller that must name a runtime
 * before it can afford the loaded registry (the turn-budget guard
 * classifies a transcript's records on every tool call) holds the names
 * through these
 * ([ADR-0026](../../../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)).
 */
export const CLAUDE_CODE_RUNTIME = "claude-code";
export const CODEX_RUNTIME = "codex";

/** Which account a pass bills against, as a harness reads it from its own login state. */
export interface AccountIdentity {
  /** The resolved identity (an email address, or an account id when no email is available); `null` when nothing resolved. */
  account: string | null;
  /** The harness this identity was resolved for; `null` when the pass command named no registered harness. */
  vendor: HarnessName | null;
  /** How `account` was resolved, present whether or not it resolved, so a `null` account still says what was tried. */
  provenance: string;
  /** Only when `account` is `null`: why nothing resolved. */
  reason: string | null;
}

/** One headless pass: the facts its command line is built from. */
export interface PassRequest {
  prompt: string;
  /** The model in the harness's own naming; none leaves the harness's default. */
  model?: string | null;
  /** The effort level; none leaves the harness's default. */
  effort?: string | null;
  /** The session id the launch minted, for a harness that takes one. */
  sessionId?: string | null;
  /** Whether the host opted in to an unattended run without sandbox or approvals, for a harness that asks for it. */
  bypass?: boolean;
  /** The host's own extra words for this harness's pass. */
  hostArgs?: readonly string[];
  /** The directory the pass works in, for a harness that names it on its command line; none names the directory it starts in. */
  cwd?: string | null;
  /** The version of the program the pass runs (`0.180.0`), for a harness whose command line depends on it; none reads it from the program's `--version`, and `null` keeps the spelling every supported version takes. */
  programVersion?: string | null;
}

/** A session a person attaches to. */
export interface InteractiveRequest {
  prompt: string;
  model?: string | null;
  effort?: string | null;
  sessionId?: string | null;
  /** The version of the program the session runs (`0.180.0`), for a harness whose command line depends on it; none reads it from the program's `--version`, and `null` keeps the spelling every supported version takes. */
  programVersion?: string | null;
}

/** The facts a transcript is found from. */
export interface TranscriptQuery {
  /** The account's configuration directory. */
  configDir: string;
  session: string;
  /** When the run was made, for a harness that files transcripts by day. */
  startedMs: number;
  /** How a directory is read: the caller's bounded walk; `onEntry` returns false to stop. */
  walk: (dir: string, onEntry: (entry: Dirent) => boolean) => boolean;
}

/** The environment a launch starts from, as the host gave it. */
export type HostEnvironment = Record<string, string | undefined>;

/** A session this process runs inside. The harness may expose only its name. */
export interface RunningSession {
  harness: HarnessName;
  session: string | null;
}

/**
 * Discovery gives every reader one shared deadline: a reader that throws,
 * rejects or answers late counts as not detected.
 */
export type RunningSessionReader = (
  env: HostEnvironment,
) =>
  | { session: string | null }
  | null
  | Promise<{ session: string | null } | null>;

/** How a claimed provider profile registers Jig's installed plugin. */
export type ProviderPluginMode = "claude-plugin";

/** How a claimed provider profile records workspace trust before a pass starts. */
export type WorkspaceTrustMode = "claude-json";

/** What a launch carries and removes for this harness. */
export interface HarnessEnvironment {
  /** The variable naming the account's configuration directory. */
  directoryVariable: string;
  /**
   * The variables a launch on the account's directory `configDir` sets: the
   * directory variable, and for a harness that keeps its state in the XDG
   * base directories, those directories beneath `configDir` for the stage.
   * Bootstrap processes keep the host's XDG directories so they can run
   * before the account directory has been claimed. Both get host anchors.
   */
  accountVariables(
    configDir: string,
    host: HostEnvironment,
    phase?: "bootstrap" | "stage",
  ): Record<string, string>;
  /** Settings a driver adds to the environment immediately before a headless pass. */
  headlessVariables?(env: HostEnvironment): Record<string, string>;
  /** Variables a launch of this harness removes, whatever the host set them to. */
  launchUnset: readonly string[];
  /**
   * The variables that hold a provider account's launch to its provider,
   * beyond the routing table's credential and base URL: for a harness that
   * reaches many providers, the inline configuration that sends `provider`
   * to `baseUrl`, with headless defaults when requested. `null` for a harness
   * the routing table's variables hold.
   */
  providerPin(
    provider: string,
    baseUrl: string | null,
    headless?: boolean,
  ): Record<string, string> | null;
  /**
   * Configuration files under `configDir` (relative paths to file contents)
   * materialized before a provider account's launch starts, where the harness
   * evaluates global policy files ahead of a repository's configuration
   * (OpenCode 2.x `$XDG_CONFIG_HOME/opencode/opencode.json`). `headless` adds
   * the rules only a pass, never an interactive attach, runs under. `null`
   * for a harness that needs no on-disk pin file.
   */
  providerPinFiles(
    provider: string,
    headless?: boolean,
  ): Readonly<Record<string, string>> | null;
  /** A provider profile's skill discovery directory, relative to configDir. */
  skillsDirectory?: string;
  /**
   * How a claimed provider profile registers Jig's installed plugin so the
   * harness resolves plugin-namespaced slash commands and plugin discovery.
   * Absent for harnesses that use `skillsDirectory` or need none.
   */
  providerPlugin?: ProviderPluginMode;
  /**
   * How a claimed provider profile records workspace trust so headless passes
   * load the repository's tracked settings without an interactive prompt.
   * Absent for harnesses that need no on-disk workspace trust entry.
   */
  workspaceTrust?: WorkspaceTrustMode;
  /**
   * Environment variables that declare a gateway or custom model's real
   * context window in tokens for a provider launch (`accounts[].context_window`).
   * Absent for harnesses that take no context-window variable.
   */
  contextWindowVariables?(
    contextWindow: number,
    model?: string,
  ): Record<string, string>;
  /**
   * Files of the host a provider account's launch copies beneath
   * `configDir` before it starts: each path relative to `configDir`, to the
   * host's file it copies, for a harness whose directories hide a file the
   * pass's other programs read (Git's default ignore and attributes files,
   * beneath the XDG configuration directory). A copy whose host file is
   * absent is removed. Absent for a harness that hides none.
   */
  hostFiles?(host: HostEnvironment): Readonly<Record<string, string>>;
  /**
   * The command that removes one session from a store the harness keeps
   * every session in (OpenCode's database), run in the account's
   * environment once the launch ends; `null` for a value that is not one of
   * the harness's session ids. Absent where `sessionStores` name each
   * session's entries.
   */
  sessionRemoval?(session: string): readonly string[] | null;
  /** The credential variables a launch on any account removes. */
  credentialVariables: readonly string[];
  /** Whether `name` is a variable the harness sets in its own sessions, removed so a launched session detects its own agent. */
  isSessionMarker(name: string): boolean;
  /** The variables the harness's own session would carry on `configDir`, for a child that must read as running inside it. */
  sessionMarkers(configDir: string): Record<string, string>;
  /**
   * The paths under the configuration directory, relative to it, where the
   * program keeps what its sessions said and touched: transcripts, file
   * snapshots, debug logs, history. Each entry in them that belongs to one
   * session carries that session's id in its name.
   */
  sessionStores: readonly string[];
}

/**
 * What the program has, as facts callers check instead of a harness's name.
 * A `false` operation (`usage`, `classifyStop`) is one the harness does not
 * supply: a caller that needs it refuses with that reason.
 */
export interface HarnessCapabilities {
  /** Whether a pass has a turn cap of its own; without one only the pass deadline bounds it. */
  turnCap: boolean;
  /** Whether an unattended pass needs the host's opt-in to run without sandbox and approvals. */
  bypassOptIn: boolean;
  /**
   * When the host's extra pass words are read: as the pass starts, kept on
   * the launch record at admission, or never, for a harness no host setting
   * names extra words for.
   */
  hostArgsAt: "launch" | "admission" | "never";
  /**
   * Whether an account signed in inside its directory (`kind: subscription`)
   * may run it. A harness that reaches many providers runs only under a
   * provider account, whose launch pins its provider.
   */
  subscriptionLogin: boolean;
  /**
   * Whether the dispatcher checks the account's sign-in before a launch and reads a sign-in failure at startup.
   * Both are Claude Code's probe and phrases today: only a harness that supplies its own may declare it.
   */
  signInProbe: boolean;
  /** Background tasks, which a headless pass turns off where the harness has them. */
  backgroundTasks: boolean;
  subagents: boolean;
  hooks: boolean;
  /** Whether a skill runs from its slash command (`/jig:drive-pr`) rather than from the prompt naming it. */
  slashCommands: boolean;
  permissionModes: boolean;
  /** A tool that asks the user a structured question. */
  structuredQuestion: boolean;
  /** Whether `usage` reads what a pass cost. */
  usage: boolean;
  /** Whether `classifyStop` reads an exit as a failure class. */
  classifyStop: boolean;
  /**
   * Whether `telemetry` reads its sessions' tokens over a window. A harness
   * that declares it supplies the `telemetry` member; one that does not
   * leaves it out, and a reader counts its launches without tokens.
   */
  telemetry: boolean;
  /**
   * Whether the harness can run a pass inside a read-only sandbox of its own,
   * one in which commands run but every write to the filesystem is refused.
   * A read-only worker on such a harness is given a shell; on any other it
   * keeps a list of file-reading tools. A harness that declares it also
   * passes its sandbox in the worker's read-only command
   * (`buildHarnessCommand` in `worker/tools.ts`), and a harness whose command
   * does not runs in no such sandbox, so it keeps the tool list.
   */
  readOnlySandbox: boolean;
  /** Whether `readQuotaWindows` reads live subscription quota windows from the account's directory. */
  quotaWindows?: boolean;
}

/** One active quota window read from a harness's local telemetry. */
export interface LiveQuotaWindow {
  name: string;
  status: string;
  percent: number;
  resetsAt: string;
  durationSec?: number;
}

/** Result of reading live quota windows for an account directory. */
export type LiveQuotaReading =
  | {
      ok: true;
      readAt: string;
      windows: LiveQuotaWindow[];
      reachedType: string | null;
    }
  | {
      ok: false;
      reason: string;
      truncated?: boolean;
    };

/** `identify`'s answer. */
export interface HarnessIdentity {
  name: HarnessName;
  /** The program as a person reads it: `Claude Code`. */
  label: string;
  /** The command that starts it: `claude`. */
  program: string;
  /** The runtime name a session detects and a route's `routing.models` row is keyed by: `claude-code`. */
  runtime: string;
  /** The program versions Jig checks before running one; `null` when no check is made. */
  versions: { minimum: string } | null;
}

/** An operation the harness does not supply. */
export type NotSupplied = "not-supplied";

/** What a pass reported using. */
export interface HarnessUsage {
  inputTokens: number;
  outputTokens: number;
  model: string | null;
  /** The cost of the whole usage in US dollars, `null` when the harness reports none. */
  costUsd: number | null;
  /** Where `costUsd` is `null` because only some of the requests reported a cost or some events could not be read. */
  partlyReported?: PartlyReported;
  /** The same usage by kind of token, where the harness's output separates them; absent where it does not. */
  tokens?: TokenBuckets;
  /** Each model's share of the usage, where more than one used tokens or some name no model; absent otherwise. */
  byModel?: ModelUsage[];
}

/** The input (cached input included) and output one model used. */
export interface ModelUsage {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
}

/** The usage of several transcripts read together, and the tokens each was first to report. */
export interface SourcedUsage {
  usage: HarnessUsage;
  /** One count per transcript, in order; together they are the usage's whole. */
  shares: number[];
  /**
   * The model the pass's own session transcripts (the leading `sessionCount`
   * sources) reported, excluding subagents; `null` when those transcripts name
   * no model.
   */
  sessionModel?: string | null;
}

/**
 * A pass's tokens by kind: `input` is the uncached input alone, so the four
 * add up to the pass's whole usage; `output` includes any reasoning output.
 */
export interface TokenBuckets {
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}

/** A subagent's transcript beside its session's, with the normalized role the program recorded for it; `null` when none was. */
export interface SubagentTranscript {
  path: string;
  role: string | null;
}

/**
 * The cost some requests reported, US dollars, and the tokens of those that
 * reported none (`null` when some step or event could not be read, so the
 * pass's total cannot be priced from tokens).
 */
export type PartlyReported =
  | {
      costUsd: number;
      unpricedInputTokens: number;
      unpricedOutputTokens: number;
    }
  | {
      costUsd: number;
      unpricedInputTokens: null;
      unpricedOutputTokens: null;
    };

/** One usage window of a quota reading: how much of it is spent and when it reopens. */
export interface QuotaWindowReading {
  /** The window's name as the program reports it (`primary`, `secondary`). */
  name: string;
  usedPercent: number;
  /** The window's length in minutes; `null` when the program does not say. */
  windowMinutes: number | null;
  /** When the window reopens, ISO 8601 UTC; `null` when the program does not say. */
  resetsAt: string | null;
}

/** An account's quota as its program last recorded it in a session file, read on this machine. */
export interface QuotaReading {
  /** When the program recorded it, ISO 8601 UTC. */
  observedAt: string;
  /** The plan the program names (`pro`), when it names one with a plan name's shape. */
  plan: string | null;
  windows: QuotaWindowReading[];
}

/** One request's tokens at the time the program recorded for it. */
export interface TimedUsage {
  atMs: number;
  model: string;
  tokens: TokenAnatomy;
}

/** What one session file says about the tokens its requests used in a window. */
export interface SessionTelemetry {
  /** Tokens by model label (`token-anatomy.ts`'s `modelLabel`). */
  byModel: Record<string, TokenAnatomy>;
  /** Each counted request with its time; empty where the program records none. */
  timed: TimedUsage[];
  /** Whether a usage record of the file did not read, so the counts are a floor. */
  partial: boolean;
  /** The model requests counted. */
  requests: number;
  /** The newest quota reading the file records in the window; `null` when it records none. */
  quota: QuotaReading | null;
  /**
   * The session this file's session was started from, when the file says
   * so (a Codex subagent's rollout names its parent's); its tokens count
   * toward that session's launch. `null` for a session of its own.
   */
  parentSession: string | null;
}

/** A session file under an account's directory, with the session it counts toward. */
export interface SessionFile {
  /** The session id: the file's own, or for a subagent's file its parent session's. */
  session: string;
  path: string;
}

/** What a listing of an account's session files found, and what it could not read. */
export interface SessionListing {
  files: SessionFile[];
  /** Directories and files that could not be read, with why: the listing left them out. */
  unread: { path: string; cause: string }[];
  /** Whether the listing stopped at its bound on entries read, so files past it were not listed. */
  truncated: boolean;
}

/** The bounded directory walk a caller passes, as `TranscriptQuery.walk`. */
export type DirectoryWalk = (
  dir: string,
  onEntry: (entry: Dirent) => boolean,
) => boolean;

/**
 * What a harness says about its sessions' tokens over a window, for a
 * reader that measures a fleet (`jig dispatch capacity` on `main`'s release). Absent on a
 * harness that supplies none; its launches are then counted without tokens.
 */
export interface HarnessTelemetry {
  /**
   * The session files under the account's directory `configDir` written at
   * or after `sinceMs`; `not-supplied` when the program keeps its sessions
   * where no file names them.
   */
  sessionFiles(
    configDir: string,
    sinceMs: number,
    walk: DirectoryWalk,
  ): Outcome<SessionListing, NotSupplied>;
  /** A reader of one session file's lines, counting the requests made in `[sinceMs, untilMs)`. */
  reader(window: { sinceMs: number; untilMs: number }): {
    line(text: string): void;
    result(): SessionTelemetry;
  };
}

/**
 * How a stopped pass is read: a plain failure, or one of the closed failure
 * classes. `too-costly` is a provider that refused the account for its
 * credit, plan or entitlement, which waiting does not clear.
 */
export type StopClass =
  | "ok"
  | "failure"
  | "rate-limited"
  | "too-costly"
  | "timeout"
  | "auth"
  | "permission-required";

export interface ProviderModelRoute {
  provider: string;
  hasVariant: boolean;
}

export interface AgentHarness {
  readonly name: HarnessName;
  readonly label: string;
  readonly program: string;
  readonly runtime: string;
  /** Its name and the versions of the program it can run. */
  identify(): HarnessIdentity;
  /** The command that runs one headless pass. */
  passCommand(request: PassRequest): string[];
  /** The command of a session a person attaches to. */
  interactiveCommand(request: InteractiveRequest): string[];
  /** The command that resumes the session `session`, run with the account's directory variable set. */
  resumeCommand(session: string): string[];
  /** A skill's invocation (`/jig:drive-pr …`) in the form the harness runs it from a prompt. */
  skillPrompt(invocation: string): string;
  /** The words that run the pass on `model`. */
  model(model: string): string[];
  /** The words that run the pass at `effort`. */
  effort(effort: string): string[];
  /** The option words a pass command names its model with. */
  readonly modelFlags: readonly string[];
  /** If the model syntax names a provider, its provider or null for a malformed model. */
  parseProviderModel?(model: string): ProviderModelRoute | null;

  /** `argv` (its model option already removed) with `model` put where this harness takes it; `firstAt` is where the removed option was. */
  withModel(
    argv: readonly string[],
    model: string,
    firstAt: number | null,
  ): string[];
  readonly environment: HarnessEnvironment;
  /** Reads the environment of a running session. Returns null when this harness was not detected. */
  runningSession?: RunningSessionReader;
  /** The account a pass started in `env` bills against, read from the harness's own login state. */
  accountIdentity(env: Record<string, string | undefined>): AccountIdentity;
  /** The key of the quota adapter that reads this harness's walls (drive-pr's quota registry); `null` when none does. */
  readonly wallReader: string | null;
  /** Where the transcript of a session is, or `null` when it was not found. */
  transcript(query: TranscriptQuery): string | null;
  /**
   * The transcripts the session's subagents wrote apart from the session's
   * own at `path`, for a harness that files them so; absent where a harness
   * writes none apart; `null` when they could not be listed whole.
   */
  subagentTranscripts?(
    path: string,
    walk: TranscriptQuery["walk"],
  ): SubagentTranscript[] | null;
  /** The tokens, model and cost a pass reported. */
  usage(output: string): Outcome<HarnessUsage, NotSupplied>;
  /** Several transcripts' usage read as one whole, with each one's share, for a harness that must tell them apart. `sessionCount` marks how many leading sources are the pass's own sessions (before subagents). */
  usageBySource?(
    sources: readonly string[],
    sessionCount?: number,
  ): Outcome<SourcedUsage, NotSupplied>;
  /** An exit and its output as one of the closed failure classes. */
  classifyStop(
    code: number | null,
    output: string,
  ): Outcome<StopClass, NotSupplied>;
  /**
   * A bounded incremental reader for the same unanswered permission request,
   * for output the driver observes as it streams instead of retaining whole.
   */
  permissionRequestScan?(): PermissionRequestScanner;
  readonly capabilities: HarnessCapabilities;
  /** Its sessions' tokens by what they bill as and its quota readings; present exactly when `capabilities.telemetry` is true. */
  readonly telemetry?: HarnessTelemetry;
  /** Read live subscription quota windows from `configDir` when `capabilities.quotaWindows` is true. */
  readQuotaWindows?(configDir: string): LiveQuotaReading;
}

/**
 * Reads a pass's printed output as it arrives, without retaining a whole event
 * line: a valid event can carry a large field, and the driver only needs the
 * tool its permission request names. `write` takes consecutive text pieces
 * (newline boundaries included); `request` is the tool found so far, or null.
 */
export interface PermissionRequestScanner {
  write(text: string): void;
  request(): string | null;
}
