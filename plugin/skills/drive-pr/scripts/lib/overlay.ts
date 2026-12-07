import { shellQuote } from "../../../../shared/cli.ts";
import { definedFields } from "../../../../shared/defined-fields.ts";
import { MODEL_TOKEN_PATTERN } from "../../../do-item/scripts/lib/routing-fields.ts";
/**
 * The consumer repository's drive-loop values, read from its Jig
 * configuration (every layer, `.config/jig.yaml` among them) through the
 * review skill's reader.
 *
 * Every field here is optional and has a mechanism default, so a repository
 * without the file still drives: the review skill that each round spawns is
 * what refuses to run in a repository that has not adopted the plugin. A file
 * that exists but cannot be parsed, or a field of the wrong type, is an error
 * rather than a silent default.
 */
import { isAbsolute, join } from "node:path";
import { ciRepairSettings } from "../../../../shared/ci-status.ts";
import { attempt, ok, type Outcome } from "../../../../shared/outcome.ts";
import {
  layersFingerprint,
  mergeLayers,
} from "../../../../shared/config-layers.ts";
import { DecodeError, isDistinctNameList } from "../../../../shared/guards.ts";
import {
  botEntries,
  configSource,
  consumerRoot,
  layeredConfig,
  readConfig,
  readRemoteName,
  remoteName,
  type ReviewBot,
} from "../../../../shared/consumer.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
  readSnapshotAt,
} from "../../../../shared/autonomy.ts";
import { verifyRemoteIsPrRepo } from "./base-drift.ts";
import {
  evidenceProblem,
  REVIEWER_EVIDENCE,
  type ReviewerEvidence,
  reviewerBotLogin,
  reviewerProfile,
} from "../../../../shared/reviewer-profiles.ts";
import { attachedTree } from "./driven-branch.ts";
import { codexPassArgsProblem } from "./codex-pass-args.ts";
import { ghCall, git, gitCallTimeoutSeconds } from "./proc.ts";
import { DEFAULT_REVIEWER_POLL_MAX_SECONDS } from "./status/reviewer-poll.ts";

let cache: { key: string; value: Record<string, unknown> } | undefined;

/**
 * The merged configuration, or `{}` when no layer exists. Re-read only when a
 * layer's path, size or modification time, or a `JIG__` variable, changes:
 * evidence predicates ask once per comment.
 */
export function readOptionalOverlay(): Record<string, unknown> {
  const root = consumerRoot();
  const key = `${root}\0${layersFingerprint(root)}`;
  if (cache?.key === key) return cache.value;
  const value = readConfig();
  cache = { key, value };
  return value;
}

/**
 * Configuration that controls a CI-repair delegate.  A driver reads the
 * repository layer of this control-plane choice from its reviewed base
 * snapshot: the pull request it repairs must not select its own repair skill
 * or model.  The user and environment layers still apply above that snapshot.
 * Outside a driver, retain the ordinary working-tree configuration used by a
 * manual repair.
 */
export function ciRepairPolicyOverlay(): Record<string, unknown> {
  const baseCommit = (process.env[POLICY_BASE_VARIABLE] ?? "").trim();
  const boundCommit = (process.env[POLICY_BOUND_VARIABLE] ?? "").trim();
  // An empty policy base occurs outside a driver too, where a manual repair
  // reads its checkout.  A driver marks a failed lookup separately: letting
  // that path read the checkout would let the PR select its own repair
  // routing precisely when the trusted policy is unavailable.
  if (baseCommit === "") {
    if (process.env.DRIVE_PR_POLICY_BASE_UNREADABLE !== "1")
      return readOptionalOverlay();
    throw new DecodeError(
      configSource("routing.subagents.ci_repair"),
      "$.routing.subagents.ci_repair",
      "the base branch's configuration cannot be read (no base-branch snapshot is available)",
    );
  }
  const commit = boundCommit || baseCommit;
  const variable =
    boundCommit === "" ? POLICY_BASE_VARIABLE : POLICY_BOUND_VARIABLE;
  const branch = boundCommit === "" ? "base" : "integration";
  const root = consumerRoot(process.cwd(), process.env);
  const snapshot = readSnapshotAt(
    commit,
    variable,
    branch,
    process.env,
    root,
    false,
  );
  if (snapshot.from !== "base") {
    const reason =
      snapshot.from === "unreadable"
        ? snapshot.reason
        : "no base-branch snapshot is available";
    throw new DecodeError(
      configSource("routing.subagents.ci_repair"),
      "$.routing.subagents.ci_repair",
      `the ${branch} branch's configuration cannot be read (${reason})`,
    );
  }
  // A null repository text keeps the pull request's file and JIG_OVERLAY out:
  // only the person- and run-owned layers may override the trusted snapshot.
  const hostLayers = layeredConfig(root, process.env, null).values;
  return mergeLayers(snapshot.values, hostLayers);
}

function section(name: string): Record<string, unknown> {
  const value = readOptionalOverlay()[name];
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error(`${name} must be an object: ${configSource(name)}`);
  return value as Record<string, unknown>;
}

/** A nonempty string field of one overlay section, if set. */
export function optionalOverlayString(
  sectionName: string,
  key: string,
): string | undefined {
  return optionalString(sectionName, key);
}

function optionalString(sectionName: string, key: string): string | undefined {
  const value = section(sectionName)[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "")
    throw new Error(
      `${sectionName}.${key} must be a nonempty string: ${configSource(`${sectionName}.${key}`)}`,
    );
  return value;
}

function nonEmptyEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

/**
 * The check-run app slug whose runs and sticky comment are the AI reviewer's
 * evidence: `DRIVE_PR_REVIEWER_APP`, else `review.reviewer_app`, else `""`
 * (none configured: reviewer checks are recognised by name alone).
 */
export function reviewerApp(): string {
  return (
    nonEmptyEnv("DRIVE_PR_REVIEWER_APP") ??
    optionalString("review", "reviewer_app") ??
    ""
  );
}

/**
 * Does the repository have an AI reviewer for the drive to wait on? Only when
 * it names one: an app (`review.reviewer_app`, `DRIVE_PR_REVIEWER_APP`) or a
 * check-run name (`review.reviewer_check_pattern`, `DRIVE_PR_REVIEWER_CHECK`).
 * The built-in check-run pattern is a default for a repository that has said
 * it has a reviewer, not a claim that every repository does, so without
 * either the drive takes no reviewer evidence and converges on threads and CI.
 */
export function reviewerExpected(): boolean {
  return (
    nonEmptyEnv("DRIVE_PR_REVIEWER_APP") !== undefined ||
    nonEmptyEnv("DRIVE_PR_REVIEWER_CHECK") !== undefined ||
    optionalString("review", "reviewer_app") !== undefined ||
    optionalString("review", "reviewer_check_pattern") !== undefined
  );
}

/** How messages name the reviewer: its app slug, or a generic phrase. */
export function reviewerLabel(): string {
  const app = reviewerApp();
  return app === "" ? "the AI reviewer" : `'${app}'`;
}

/**
 * The anchored pattern naming the posting reviewer's check run:
 * `DRIVE_PR_REVIEWER_CHECK`, else `review.reviewer_check_pattern`, else the
 * reviewer app's built-in profile, else `AI review` with an optional
 * parenthesised arm suffix.
 */
export function reviewerCheckPattern(): string {
  return (
    nonEmptyEnv("DRIVE_PR_REVIEWER_CHECK") ??
    optionalString("review", "reviewer_check_pattern") ??
    defaultReviewerCheckFor(reviewerApp())
  );
}

/** The posting reviewer's check-run name where the repository names no pattern and no known app. */
export const DEFAULT_REVIEWER_CHECK = "^ai[ _-]?review(\\s*\\(.+\\))?$";

/** The ceiling for a drive's reviewer polling back-off, in whole seconds. */
export function reviewerPollMaxSeconds(): number {
  const value = section("review").reviewer_poll_max_seconds;
  if (value === undefined || value === null)
    return DEFAULT_REVIEWER_POLL_MAX_SECONDS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new DecodeError(
      configSource("review.reviewer_poll_max_seconds"),
      "$.review.reviewer_poll_max_seconds",
      "must be a whole number of at least 1",
    );
  return value;
}

/** The check-run pattern for the app `app` where the repository names none: its profile's, else the default. */
export function defaultReviewerCheckFor(app: string | null): string {
  return reviewerProfile(app ?? "")?.checkPattern ?? DEFAULT_REVIEWER_CHECK;
}

/**
 * How the reviewer records the commit it reviewed:
 * `DRIVE_PR_REVIEWER_EVIDENCE`, else `review.reviewer_evidence`, else the
 * reviewer app's built-in profile, else `sticky` (`reviewer-profiles.ts`).
 */
export function reviewerEvidence(): ReviewerEvidence {
  const value =
    nonEmptyEnv("DRIVE_PR_REVIEWER_EVIDENCE") ??
    optionalString("review", "reviewer_evidence");
  if (value === undefined)
    return reviewerProfile(reviewerApp())?.evidence ?? "sticky";
  if (!(REVIEWER_EVIDENCE as readonly string[]).includes(value))
    throw new DecodeError(
      configSource("review.reviewer_evidence"),
      "$.review.reviewer_evidence",
      `must be one of ${REVIEWER_EVIDENCE.join(", ")} (got '${value}')`,
    );
  return value as ReviewerEvidence;
}

/**
 * Why the drive could not read the evidence of the reviewer the repository
 * names, so that a drive would wait for it until `--timeout`; `null` when it
 * can, or when no reviewer is expected. A malformed field throws, as every
 * field here does.
 */
export function reviewerEvidenceProblem(): string | null {
  return reviewerExpected()
    ? evidenceProblem(reviewerApp(), reviewerEvidence())
    : null;
}

/**
 * `review.draft_skipping_reviewers`: the GitHub Apps whose reviewers skip
 * draft pull requests and must have run on a head after it was marked Ready
 * before the merge-ready announcement vouches for it; `[]` when not set.
 * The list is the base branch's, in a driver pass and in the standalone
 * announcement alike (both name the commit in `$DRIVE_PR_POLICY_BASE`), never
 * the pull request's own file nor a user, environment or overlay layer, so
 * the change being certified cannot empty its own gate. A stacked layer's
 * list adds to the integration branch's (`$DRIVE_PR_POLICY_BOUND`), never
 * removes from it. A base whose policy cannot be read, or whose `review`
 * section is not a mapping, throws.
 */
export function draftSkippingReviewers(): string[] {
  const field = "review.draft_skipping_reviewers";
  const refuse = (message: string): never => {
    throw new DecodeError(configSource(field), `$.${field}`, message);
  };
  const listAt = (
    snapshot: ReturnType<typeof readSnapshotAt>,
    branch: string,
  ): string[] => {
    if (snapshot.from !== "base")
      return refuse(
        `the ${branch} branch's configuration cannot be read (${
          snapshot.from === "unreadable" ? snapshot.reason : "no snapshot"
        })`,
      );
    const review = snapshot.values.review;
    if (review === undefined || review === null) return [];
    if (typeof review !== "object" || Array.isArray(review))
      return refuse(`the ${branch} branch's review section must be a mapping`);
    const value = (review as Record<string, unknown>).draft_skipping_reviewers;
    if (value === undefined || value === null) return [];
    if (!isDistinctNameList(value))
      return refuse("must be a list of distinct GitHub App slugs");
    return value;
  };
  const root = consumerRoot(process.cwd(), process.env);
  const base = listAt(
    readSnapshotAt(
      (process.env[POLICY_BASE_VARIABLE] ?? "").trim(),
      POLICY_BASE_VARIABLE,
      "base",
      process.env,
      root,
    ),
    "base",
  );
  const boundCommit = (process.env[POLICY_BOUND_VARIABLE] ?? "").trim();
  if (boundCommit === "") return base;
  const bound = listAt(
    readSnapshotAt(
      boundCommit,
      POLICY_BOUND_VARIABLE,
      "integration",
      process.env,
      root,
    ),
    "integration",
  );
  return [...new Set([...bound, ...base])];
}

/**
 * The marker that identifies the reviewer's sticky summary comment:
 * `DRIVE_PR_STICKY_MARKER`, else `review.sticky_marker`, else
 * `<!-- ai-code-review -->`.
 */
export function stickyMarker(): string {
  return (
    nonEmptyEnv("DRIVE_PR_STICKY_MARKER") ??
    optionalString("review", "sticky_marker") ??
    DEFAULT_STICKY_MARKER
  );
}

/**
 * The marker the reviewer stamps its reviewed commit with in that comment:
 * `DRIVE_PR_SHA_MARKER`, else `review.reviewed_sha_marker`, else
 * `ai-reviewed-sha`.
 */
export function reviewedShaMarker(): string {
  return (
    nonEmptyEnv("DRIVE_PR_SHA_MARKER") ??
    optionalString("review", "reviewed_sha_marker") ??
    DEFAULT_REVIEWED_SHA_MARKER
  );
}

export const DEFAULT_STICKY_MARKER = "<!-- ai-code-review -->";
export const DEFAULT_REVIEWED_SHA_MARKER = "ai-reviewed-sha";

/**
 * The marker around the reviewer's notice, in that comment, that it did not
 * review a pushed head: `DRIVE_PR_SKIP_NOTICE_MARKER`, else
 * `review.skip_notice_marker`, else `ai-review-skip-notice`.
 */
export function skipNoticeMarker(): string {
  return (
    nonEmptyEnv("DRIVE_PR_SKIP_NOTICE_MARKER") ??
    optionalString("review", "skip_notice_marker") ??
    "ai-review-skip-notice"
  );
}

/** `review.bots` entries, else a known reviewer app's bot; else `undefined`. */
export function reviewBotEntries(): (string | ReviewBot)[] | undefined {
  const bots = section("review").bots;
  if (bots === undefined && reviewerProfile(reviewerApp()))
    return [reviewerBotLogin(reviewerApp())];
  if (!Array.isArray(bots)) return undefined;
  return bots.filter(
    (b): b is string | ReviewBot =>
      (typeof b === "string" && b !== "") ||
      (typeof b === "object" &&
        b !== null &&
        typeof (b as { login?: unknown }).login === "string" &&
        (b as { login: string }).login !== ""),
  );
}

/** `review.bots`: the logins the review skill treats as reviewers. */
export function reviewBots(): string[] {
  return botEntries(reviewBotEntries() ?? []).map((b) => b.login);
}

/**
 * `review.severity_formats`, unparsed: `lib/severity-formats.ts` validates
 * it.
 */
export function reviewSeverityFormats(): unknown {
  return section("review").severity_formats;
}

/**
 * Is this comment author the posting reviewer, whose sticky comment is a
 * witness? Its app's bot login when an app is configured, else any login in
 * `review.bots`.
 */
export function isReviewerLogin(login: string): boolean {
  const app = reviewerApp();
  if (app !== "") return login === `${app}[bot]`;
  return login !== "" && reviewBots().includes(login);
}

/** `gates.command`: the repository's complete local checks, if declared. */
export function gatesCommand(): string | undefined {
  return optionalString("gates", "command");
}

/**
 * `drive.validation_plan_command`: changed files on stdin (one per line), the
 * validation plan as JSON on stdout.
 */
export function validationPlanCommand(): string | undefined {
  return optionalString("drive", "validation_plan_command");
}

/** `drive.load_guard_command`: waits until the machine can take heavy checks. */
export function loadGuardCommand(): string | undefined {
  return optionalString("drive", "load_guard_command");
}

/**
 * `drive.change_areas_catalog`, resolved against the repository root, or
 * `undefined` when not configured.
 */
export function changeAreasCatalogPath(
  root = consumerRoot(),
): string | undefined {
  const path = optionalString("drive", "change_areas_catalog");
  if (path === undefined) return undefined;
  return isAbsolute(path) ? path : join(root, path);
}

/** `drive.reviews_drafts`: does the AI reviewer review draft PRs; `undefined` when unknown. */
export function reviewsDrafts(): boolean | undefined {
  const value = section("drive").reviews_drafts;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean")
    throw new Error(
      `drive.reviews_drafts must be true or false: ${configSource("drive.reviews_drafts")}`,
    );
  return value;
}

/** The round budget a drive gets when neither `--max-rounds` nor `drive.max_rounds` sets one. */
export const DEFAULT_MAX_ROUNDS = 10;

/** `drive.max_rounds`: the repository's default round budget; `undefined` when not configured. */
export function maxRoundsSetting(): number | undefined {
  const value = section("drive").max_rounds;
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new Error(
      `drive.max_rounds must be a whole number of at least 1: ${configSource("drive.max_rounds")}`,
    );
  return value as number;
}

/** How many passes killed at their deadline a drive restarts from before it stops. */
export const DEFAULT_PASS_DEADLINE_RETRIES = 2;

/** `drive.pass_deadline_retries`: whole number ≥ 0; `undefined` when not configured. */
export function passDeadlineRetriesSetting(): number | undefined {
  const value = section("drive").pass_deadline_retries;
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new DecodeError(
      configSource("drive.pass_deadline_retries"),
      "$.drive.pass_deadline_retries",
      "must be a whole number of at least 0",
    );
  return value as number;
}

/** `drive.ci_repair_rounds`: whole number ≥ 0; `undefined` when not configured. */
export function ciRepairRoundsSetting(): number | undefined {
  const value = section("drive").ci_repair_rounds;
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new DecodeError(
      configSource("drive.ci_repair_rounds"),
      "$.drive.ci_repair_rounds",
      "must be a whole number of at least 0",
    );
  return value as number;
}

/** The model each pass runs on when neither `--pass-model` nor `drive.pass_model` names one: Claude Code's alias for the latest Sonnet. */
export const DEFAULT_PASS_MODEL = "sonnet";

/** A model as a pass command takes it: one word without a leading dash (id, alias or routing tier), the routing model-token grammar. */
export const PASS_MODEL_PATTERN = MODEL_TOKEN_PATTERN;

/** `drive.pass_model`: the model, alias or routing tier each pass runs on; `undefined` when not configured. */
export function passModelSetting(): string | undefined {
  const value = section("drive").pass_model;
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !PASS_MODEL_PATTERN.test(value))
    throw new DecodeError(
      configSource("drive.pass_model"),
      "$.drive.pass_model",
      "must be one word naming a model, a Claude Code alias or a routing tier",
    );
  return value;
}

/** The extra arguments a pass command gets when neither `--pass-args` nor `drive.pass_args` names any. */
export const DEFAULT_PASS_ARGS: readonly string[] = [];

/**
 * One word of a pass command's extra arguments: no whitespace, and none of
 * the words `refusedPassArgs` refuses. The audit's schema lists the same
 * pattern for the field, and its check of the host's user file reads
 * `passArgsProblem`.
 */
export const PASS_ARG_PATTERN =
  /^(?!(?:--|-p|--print|--model)$)(?!--model=)\S+$/;

/**
 * Claude Code's options that require a value, as `claude --help` lists them
 * in 2.1.311 (with the ones it accepts and does not list, such as
 * `--max-turns`). Left last, one takes the drive's `-p` as its value. `--model`
 * is not here: `refusedPassArgs` refuses it wherever it stands. An option whose
 * value is optional (`--debug`, `--resume`) leaves a following dash word alone.
 */
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--add-dir",
  "--agent",
  "--agents",
  "--allowed-tools",
  "--allowedTools",
  "--append-system-prompt",
  "--append-system-prompt-file",
  "--autocompact",
  "--betas",
  "--debug-file",
  "--disallowed-tools",
  "--disallowedTools",
  "--effort",
  "--environment",
  "--fallback-model",
  "--file",
  "--input-format",
  "--json-schema",
  "--max-budget-usd",
  "--max-turns",
  "--mcp-config",
  "-n",
  "--name",
  "--output-format",
  "--permission-mode",
  "--permission-prompt-tool",
  "--permission-prompts",
  "--plugin-dir",
  "--plugin-url",
  "--remote-control-session-name-prefix",
  "--session-id",
  "--setting-sources",
  "--settings",
  "--system-prompt",
  "--system-prompt-file",
  "--system-prompt-snapshot",
  "--tools",
]);

/**
 * Why `words` cannot be extra arguments of a pass command, `undefined` when
 * they can: the model has its own setting, the drive writes the prompt, and
 * an option needs its value before the drive's `-p`.
 */
export function refusedPassArgs(words: readonly string[]): string | undefined {
  if (words.includes("--"))
    return "cannot hold --: it would end the pass command's options and turn -p into its prompt";
  const last = words[words.length - 1];
  if (last !== undefined && VALUE_OPTIONS.has(last))
    return `cannot end with ${last}: it needs a value after it, and the drive's -p would be read as that value`;
  const word = words.find(
    (w) =>
      w === "-p" ||
      w === "--print" ||
      w === "--model" ||
      w.startsWith("--model="),
  );
  return word === undefined
    ? undefined
    : `cannot hold ${word}: drive.pass_model or --pass-model sets the model, and the drive writes -p and its prompt`;
}

/** Why `value` cannot be `drive.pass_args`, `undefined` when it can. */
export function passArgsProblem(value: unknown): string | undefined {
  return Array.isArray(value) &&
    value.every((w) => typeof w === "string" && PASS_ARG_PATTERN.test(w))
    ? refusedPassArgs(value)
    : "must be a list of words, each a string without spaces, such as [--permission-mode, bypassPermissions]";
}

/** `drive.pass_args`: extra arguments for a Claude Code pass command; `undefined` when not configured. */
export function passArgsSetting(): string[] | undefined {
  const value = section("drive").pass_args;
  if (value === undefined || value === null) return undefined;
  const problem = passArgsProblem(value);
  if (problem !== undefined)
    throw new DecodeError(
      configSource("drive.pass_args"),
      "$.drive.pass_args",
      problem,
    );
  return value as string[];
}

/** `drive.codex_pass_args`: extra arguments for a Codex pass command (`codex-pass-args.ts`); `undefined` when not configured. */
export function codexPassArgsSetting(): string[] | undefined {
  const value = section("drive").codex_pass_args;
  if (value === undefined || value === null) return undefined;
  const problem = codexPassArgsProblem(value);
  if (problem !== undefined)
    throw new DecodeError(
      configSource("drive.codex_pass_args"),
      "$.drive.codex_pass_args",
      problem,
    );
  return value as string[];
}

/** Whether a Codex pass gets the bypass when the host does not set `drive.codex_bypass`. */
export const DEFAULT_CODEX_BYPASS = false;

/** `drive.codex_bypass`: whether this host gives a Codex pass the bypass. */
export function codexBypassSetting(): boolean {
  const value = section("drive").codex_bypass;
  if (value === undefined || value === null) return DEFAULT_CODEX_BYPASS;
  if (typeof value !== "boolean")
    throw new DecodeError(
      configSource("drive.codex_bypass"),
      "$.drive.codex_bypass",
      "must be true or false",
    );
  return value;
}

/** How a skill arms a drive: `do_item.arm_drive`'s values. */
export const ARM_DRIVE_MODES = ["auto", "tab", "background", "print"] as const;
export type ArmDriveMode = (typeof ARM_DRIVE_MODES)[number];

/** How a drive is armed when `do_item.arm_drive` is not set. */
export const DEFAULT_ARM_DRIVE: ArmDriveMode = "auto";

/** Whether `value` is one of `do_item.arm_drive`'s values. */
export function isArmDriveMode(value: unknown): value is ArmDriveMode {
  return ARM_DRIVE_MODES.some((mode) => mode === value);
}

/** `do_item.arm_drive`: how do-item and drive-pr arm a drive; `undefined` when not configured. */
export function armDriveSetting(): ArmDriveMode | undefined {
  const value = section("do_item").arm_drive;
  if (value === undefined || value === null) return undefined;
  if (!isArmDriveMode(value))
    throw new DecodeError(
      configSource("do_item.arm_drive"),
      "$.do_item.arm_drive",
      `must be one of ${ARM_DRIVE_MODES.join(", ")}`,
    );
  return value;
}

/**
 * `ci.required_checks`: the exact check-run names that certify a head, or
 * `undefined` when not configured (the drive then derives them from the base
 * branch's protection). An empty list is a deliberate "none".
 */
export function requiredChecksSetting(): string[] | undefined {
  const value = section("ci").required_checks;
  if (value === undefined || value === null) return undefined;
  if (!isDistinctNameList(value))
    throw new Error(
      `ci.required_checks must be a list of distinct nonempty check names: ${configSource("ci.required_checks")}`,
    );
  return value;
}

/**
 * `ci.hold_label`: the label the repository's workflows honour by skipping
 * their expensive jobs on intermediate pushes, or `undefined` when the
 * repository has no such convention (every push runs its normal CI).
 */
export function ciHoldLabelSetting(): string | undefined {
  return optionalString("ci", "hold_label");
}

/**
 * `ci.repair_skill`: the skill a CI-repair pass is told to load before it
 * repairs, `undefined` when the repository names none; a failure when the
 * configuration cannot be read or the name is not a skill's.
 */
export function ciRepairSkillSetting(
  overlay: () => Record<string, unknown> = readOptionalOverlay,
): Outcome<string | undefined> {
  const config = attempt("invalid-config", "the configuration", () =>
    overlay(),
  );
  if (!config.ok) return config;
  const read = ciRepairSettings(config.value);
  return read.ok ? ok(read.value.repairSkill) : read;
}

/**
 * Argv that runs a configured command line through the platform shell. The
 * command is the consumer's own text from its configuration file, so it is a
 * shell command by contract.
 */
export function shellArgv(command: string): string[] {
  return process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", command]
    : ["sh", "-c", command];
}

const baseBranchCache = new Map<string, string | null>();

/**
 * The branch pull requests target and rounds diff against, without the
 * remote prefix: `DRIVE_PR_BASE_BRANCH`, else `repository.base_branch`, else
 * derived — the clone's `<remote>/HEAD` when it has one (no network; the
 * remote is `repository.remote`, else `origin`), else
 * `gh repo view --json defaultBranchRef`. A derived answer is cached per
 * process and repository.
 * `trustedOnly` skips `repository.base_branch`, which a pull request's own
 * checkout can set: the answer is then the environment's, else derived.
 * `null` when none of them answers; callers fail closed on it.
 */
export async function baseBranch(
  root: string,
  timeoutSec?: number,
  trustedOnly = false,
): Promise<string | null> {
  const explicit =
    nonEmptyEnv("DRIVE_PR_BASE_BRANCH") ??
    (trustedOnly ? undefined : optionalString("repository", "base_branch"));
  if (explicit !== undefined) return explicit;
  const cached = baseBranchCache.get(root);
  if (cached !== undefined) return cached;
  let derived: string | null = null;
  const remote = remoteName(consumerRoot(root));
  const head = await git(
    [
      "-C",
      root,
      "symbolic-ref",
      "--quiet",
      "--short",
      `refs/remotes/${remote}/HEAD`,
    ],
    { stderr: "ignore", timeoutSec: gitTimeout(timeoutSec) },
  );
  const fromHead = head.stdout.trim();
  if (head.code === 0 && fromHead.startsWith(`${remote}/`))
    derived = fromHead.slice(`${remote}/`.length);
  if (derived === null) {
    const view = await ghCall(
      [
        "repo",
        "view",
        "--json",
        "defaultBranchRef",
        "-q",
        ".defaultBranchRef.name",
      ],
      {
        cwd: root,
        stderr: "ignore",
        ...definedFields({ timeoutSec }),
      },
    );
    const name = view.stdout.trim();
    if (view.code === 0 && /^[^\s~^:?*[\\]+$/.test(name)) derived = name;
  }
  // Only an answer is cached: a call that failed, or ran out of a caller's
  // tighter deadline, is retried by the next caller.
  if (derived !== null) baseBranchCache.set(root, derived);
  return derived;
}

/** The sentence a caller prints when `baseBranch` returns `null`. */
export function baseBranchUnknown(remote: string): string {
  return `the base branch is unknown: set repository.base_branch in .config/jig.yaml (or DRIVE_PR_BASE_BRANCH), or give this clone a ${remote}/HEAD (git remote set-head ${remote} --auto)`;
}

/**
 * The branch pull request `pr` targets, without the remote prefix, or `null`
 * when it cannot be read. `pr === ""` reads the pull request of the current
 * branch, or the one a detached tree's attach recorded. For a stacked layer
 * this is the layer below, not the integration
 * branch.
 */
export async function pullRequestBaseBranch(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<string | null> {
  pr = await attachedPr(root, pr, timeoutSec);
  const selector = pr === "" ? [] : [pr];
  const view = await ghCall(
    ["pr", "view", ...selector, "--json", "baseRefName", "-q", ".baseRefName"],
    {
      cwd: root,
      stderr: "ignore",
      ...definedFields({ timeoutSec }),
    },
  );
  const name = view.stdout.trim();
  return view.code === 0 && /^[^\s~^:?*[\\]+$/.test(name) ? name : null;
}

/**
 * `pr`, or for `""` on a detached head the pull request the tree's attach
 * recorded (`lib/driven-branch.ts`), since a detached head has no branch for
 * `gh pr view` to read; `""` otherwise.
 */
async function attachedPr(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<string> {
  if (pr !== "") return pr;
  const record = await attachedTree(boundedGit(timeoutSec), root, {
    timeoutSec: gitTimeout(timeoutSec),
  });
  return record === null ? "" : String(record.pr);
}

/**
 * Whether the current branch has a pull request, or `null` when it cannot be
 * told. A detached HEAD is `null`, not `false`: it only says the branch cannot
 * be named, and the checked-out commit may still be a pull request's head.
 */
async function currentBranchHasPullRequest(
  root: string,
  timeoutSec?: number,
): Promise<boolean | null> {
  const head = await git(
    ["-C", root, "symbolic-ref", "--quiet", "--short", "HEAD"],
    { stderr: "ignore", timeoutSec: gitTimeout(timeoutSec) },
  );
  const branch = head.stdout.trim();
  if (head.code !== 0 || branch === "") return null;
  const list = await ghCall(
    [
      "pr",
      "list",
      "--head",
      branch,
      "--state",
      "all",
      "--json",
      "number",
      "-q",
      "length",
    ],
    {
      cwd: root,
      stderr: "ignore",
      ...definedFields({ timeoutSec }),
    },
  );
  const count = list.stdout.trim();
  if (list.code !== 0 || !/^\d+$/.test(count)) return null;
  return count !== "0";
}

/**
 * The branch pull request `pr` targets and the `owner/name` of the repository
 * the pull request itself lives in, read from its own URL, or `null` when
 * either cannot be read. Taking the repository from the pull request rather
 * than from `gh repo view` binds it to the selector: a pull request URL from
 * another repository names that repository, not this clone's.
 */
async function pullRequestBase(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<{ branch: string; repo: string; url: string } | null> {
  const selector = pr === "" ? [] : [pr];
  const view = await ghCall(
    ["pr", "view", ...selector, "--json", "baseRefName,url"],
    {
      cwd: root,
      stderr: "ignore",
      ...definedFields({ timeoutSec }),
    },
  );
  if (view.code !== 0) return null;
  let meta: { baseRefName?: unknown; url?: unknown };
  try {
    meta = JSON.parse(view.stdout) as typeof meta;
  } catch {
    return null;
  }
  const branch = typeof meta.baseRefName === "string" ? meta.baseRefName : "";
  const url = typeof meta.url === "string" ? meta.url : "";
  const repo = /^https?:\/\/[^/]+\/([^/\s]+\/[^/\s]+)\/pull\/\d+\/?$/.exec(url);
  if (repo === null || !/^[^\s~^:?*[\\]+$/.test(branch)) return null;
  return { branch, repo: repo[1] as string, url };
}

const prBaseRefCache = new Map<string, { ref: string } | { error: string }>();

/**
 * `refs/remotes/<remote>/<branch>` (the remote is `repository.remote`, else
 * `origin`) for the branch pull request `pr` targets: the
 * base a round diffs against. A stacked layer's base is the layer below, so
 * its round sees only its own layer and never counts what a base sync brought
 * in from the layers beneath it. `pr === ""` reads the current branch's pull
 * request; a branch positively established to have none diffs against the
 * integration branch.
 *
 * Fails closed, with the reason, when the pull request's base cannot be
 * established: the pull request cannot be read (including on a detached
 * HEAD no attach recorded, where `pr` must be given), the remote is not the repository the pull
 * request lives in (compared by owner, name and resolved forge host), or the base has no remote-tracking ref in this clone. No
 * other branch stands in for it: the integration branch can cover fewer files
 * than the real base (a file a lower layer changed and this layer changed
 * back, or a backport whose commit the integration branch already holds).
 * Every git and `gh` call is bounded by `timeoutSec` when it is given.
 * Cached per process, repository and pull request.
 */
export async function prBaseRef(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<{ ref: string } | { error: string }> {
  pr = await attachedPr(root, pr, timeoutSec);
  const key = `${root}\0${pr}`;
  const cached = prBaseRefCache.get(key);
  if (cached !== undefined) return cached;
  const result = await uncachedPrBaseRef(root, pr, timeoutSec);
  prBaseRefCache.set(key, result);
  return result;
}

/**
 * `prBaseRef` read afresh, for a long-running caller that must see a pull
 * request retargeted at another base while it runs: the driver, which
 * resolves the base its policy is read from once per round.
 */
export async function freshPrBaseRef(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<{ ref: string } | { error: string }> {
  return uncachedPrBaseRef(
    root,
    await attachedPr(root, pr, timeoutSec),
    timeoutSec,
  );
}

async function uncachedPrBaseRef(
  root: string,
  pr: string,
  timeoutSec?: number,
): Promise<{ ref: string } | { error: string }> {
  const remote = readRemoteName(consumerRoot(root));
  return "error" in remote
    ? remote
    : resolvePrBaseRef(root, remote.remote, pr, timeoutSec);
}

async function resolvePrBaseRef(
  root: string,
  remote: string,
  pr: string,
  timeoutSec?: number,
): Promise<{ ref: string } | { error: string }> {
  const which =
    pr === "" ? "this branch's pull request" : `pull request #${pr}`;
  const base = await pullRequestBase(root, pr, timeoutSec);
  if (base === null) {
    if (
      pr === "" &&
      (await currentBranchHasPullRequest(root, timeoutSec)) === false
    ) {
      const branch = await baseBranch(root, timeoutSec);
      if (branch === null) return { error: baseBranchUnknown(remote) };
      const tracked = await trackingRef(
        root,
        remote,
        branch,
        "the integration branch",
        timeoutSec,
      );
      if ("ref" in tracked)
        process.stderr.write(
          `note: this branch has no pull request; diffing against the integration branch ${tracked.ref}\n`,
        );
      return tracked;
    }
    return {
      error: `cannot read the base branch of ${which}, which the round diffs against${pr === "" ? "; name the pull request explicitly" : ""}`,
    };
  }
  const check = await verifyRemoteIsPrRepo(
    boundedGit(timeoutSec),
    root,
    base.repo,
    undefined,
    remote,
    base.url,
  );
  if (!check.ok)
    return {
      error: `cannot trust ${remote}/${base.branch}, the base of ${which}: ${check.why}`,
    };
  return trackingRef(
    root,
    remote,
    base.branch,
    `the base of ${which}`,
    timeoutSec,
  );
}

/**
 * `refs/remotes/<remote>/<branch>` once it is verified to name a commit in
 * this clone. Fully qualified: a local branch named `<remote>/<branch>` would
 * make the shorthand resolve to something other than the ref verified here.
 */
async function trackingRef(
  root: string,
  remote: string,
  branch: string,
  role: string,
  timeoutSec?: number,
): Promise<{ ref: string } | { error: string }> {
  const ref = `refs/remotes/${remote}/${branch}`;
  const tracking = await git(
    ["-C", root, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { stderr: "ignore", timeoutSec: gitTimeout(timeoutSec) },
  );
  if (tracking.code !== 0)
    return {
      error: `${remote}/${branch}, ${role}, is not in this clone; run git fetch ${shellQuote(remote)} ${shellQuote(`+refs/heads/${branch}:${ref}`)}`,
    };
  return { ref };
}

/** A git runner whose every call is held to the caller's smaller timeout. */
function boundedGit(timeoutSec?: number): typeof git {
  return (args, opts) => {
    const deadline =
      timeoutSec === undefined
        ? opts?.timeoutSec
        : Math.min(timeoutSec, opts?.timeoutSec ?? gitCallTimeoutSeconds());
    return git(args, {
      ...opts,
      ...definedFields({ timeoutSec: deadline }),
    });
  };
}

/** The git deadline, tightened to a caller's smaller timeout when it has one. */
function gitTimeout(timeoutSec?: number): number {
  const bound = gitCallTimeoutSeconds();
  return timeoutSec === undefined ? bound : Math.min(timeoutSec, bound);
}
