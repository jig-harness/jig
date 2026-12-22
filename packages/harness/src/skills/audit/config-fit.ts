#!/usr/bin/env bun
/**
 * How well the repository's `.config/jig.yaml` fits the repository and this
 * plugin version. Reports, each with a stable id:
 *
 *   - fields the schema does not know, refuses, has retired, or reads only
 *     under an older name, and values of the wrong shape (`config-schema.yaml`);
 *   - what the skills' own validation rejects;
 *   - derivations that fail: a command whose program or script does not
 *     exist, a configured path that is missing, an integration branch that
 *     cannot be found, a required check that never runs, an unreachable tracker;
 *   - on GitHub Issues, each issue facet whose store the configuration does
 *     not name: the line that names the store in force, or the conflict that
 *     fails its reads and writes;
 *   - declared values the repository contradicts, such as `stacking: none`
 *     with stacked pull requests open, or an AI reviewer named that posted on
 *     no recent pull request (or one that ran while none is named), or a
 *     `pull_requests.title_pattern` that most of the integration branch's
 *     recent commit subjects do not follow;
 *   - the checkout itself: HEAD behind the integration branch, an origin/HEAD
 *     that names another branch than the forge's default, `.context/` not
 *     ignored, and what the former `groundwork` plugin left behind (its
 *     overlay file, its names in instructions and settings, its fields);
 *   - a slash command in `issue_tracker.file_command` that resolves nowhere,
 *     commands CI runs that the gate command does not appear to (a
 *     heuristic), and a gate program the Claude Code settings do not allow;
 *   - configured tracker labels the label taxonomy (`issue_tracker.taxonomy`,
 *     else `label-taxonomy.yaml`) does not define, a `review.taxonomy.types`
 *     that differs from its types, and a tracker kept with no weekly sweep;
 *   - workflow steps that open pull requests with no `automation:` label;
 *   - settings the repository's shape suggests but does not use;
 *   - the facts a profile suggestion rests on (`lib/profile-facts.ts`):
 *     contributors, deploy signals in CI and in tracked deploy
 *     configuration, compliance documents, the lightest profile they
 *     support, and another profile to consider beside it or beside the one
 *     the audit record declares.
 *
 * The values the repository implies come from the shared detector
 * (`shared/detect.ts`), each with the fact it was read from; this script
 * offers the ones the file leaves unset (`lib/suggestions.ts`), and together
 * they make a starter configuration (the detector's `draftConfig`): a whole
 * file for a repository without one, the fields to add for a repository with
 * one.
 *
 * Read-only: it runs `git` and, unless `--offline`, read-only `gh` calls and
 * one tracker read. A question it cannot answer is reported as unchecked,
 * never as a pass. It never writes the configuration; the starter is printed.
 *
 * Usage (from anywhere inside the repository under audit):
 *   bun config-fit.ts [--offline] [--json | --draft] [--record <path>]
 *
 *   --json   the whole report, the starter configuration included (`draft`)
 *   --draft  only the starter configuration, or a line saying there is
 *            nothing to suggest; exits 0 whatever the findings
 *
 * A finding the audit record declines (`config/<id>` in its `declined` refs)
 * is listed as declined instead of reported again, until its revisit date.
 * An error is reported whatever the record says: a decline records a
 * preference, and the skills refuse the file regardless.
 *
 * Exit codes: 0 no errors; 1 at least one error; 2 usage or an unreadable
 * configuration file.
 */
import { installedPlugin } from "../plugin-skills.ts";
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import {
  sizePointsFindings,
  skillValidation,
} from "./lib/section-validation.ts";
import { render } from "./lib/config-fit-render.ts";
export { render } from "./lib/config-fit-render.ts";
import {
  formatDisplayValue,
  isMapping as isRecord,
  readConfigFile,
} from "../../../../../plugin/shared/config-layers.ts";
import { machineLayers } from "./lib/machine-layers.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  consumerRoot,
  layeredConfig,
  OVERLAY_RELPATH,
  overlayPath,
  reviewerSelection,
} from "../../../../../plugin/shared/consumer.ts";
import { parseTrackerConfig } from "../../../../../plugin/shared/tracker/config.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import { trackerProbeable } from "./lib/tracker-probe.ts";
import { trackerFindings, reachTracker } from "./lib/tracker-fit.ts";
import { ghCall } from "../../../../../plugin/shared/proc.ts";
import { type AuditRecord, parseRecord, RECORD_RELPATH } from "./lib/record.ts";
import { fileFindings } from "./lib/automation-fit.ts";
import { guidanceFindings } from "./lib/guidance-fit.ts";
import {
  behindIntegrationBranch,
  titlePatternFindings,
} from "./lib/trunk-fit.ts";
import { policyFindings, trustedFit } from "./lib/pr-policy-fit.ts";
import { pathFindings } from "./lib/path-fit.ts";
import { ciPolicyFindings } from "./lib/ci-policy-fit.ts";
import { reviewerEvidenceRule, reviewerFindings } from "./lib/reviewer-fit.ts";
import {
  trackedNeeds,
  newerInstalledVersion,
  onDisk,
  pluginVersion,
  today,
  trackedFiles,
} from "./lib/repo.ts";
import {
  BUILTINS,
  ELSEWHERE,
  gateCiFindings,
  NPM_SCRIPT_ALIASES,
  operandsOf,
  RUNNER_COMMANDS,
  RUNNERS,
  SCRIPT_FILE,
} from "./lib/gate-ci-fit.ts";
import {
  ASSIGNMENT,
  commandSegments,
  commandWords,
  draftConfig,
  type ForgeRepo,
  forgeRepo,
  gateCommand,
  ghJson,
  issueKeySources,
  makefileOf,
  mergedPulls,
  normalLogin,
  OPEN_PULL_LIMIT,
  type OpenPull,
  openPulls,
  originHead,
  packageScripts,
  type Pull,
  reviewBots,
  reviewerCounts,
  run,
  scan,
  stackedPulls,
  texts,
  withoutAssignments,
} from "../../shared/detect.ts";
import {
  botsSupplied,
  catalogSuggestion,
  repoSlugSuggestion,
  stackingSuggestion,
  type Suggestion,
  suggest,
  suggestedFacts,
  suggestionId,
  trackerTeamSuggestion,
} from "./lib/suggestions.ts";
import {
  type ProfileFacts,
  profileFactLines,
  profileFacts,
} from "./lib/profile-facts.ts";
import {
  at,
  checkConfig,
  type Field,
  type Finding,
  loadSchema,
  type Schema,
} from "./lib/schema.ts";

export interface FitReport {
  file: string;
  configured: boolean;
  forge: "checked" | "unchecked" | "offline";
  facts: Record<string, string>;
  /** What a profile suggestion rests on, and the suggestion; also summarised in `facts`. */
  profile_facts?: ProfileFacts;
  findings: Finding[];
  declined: { finding: Finding; reason: string; revisit_when: string }[];
  /** The values the repository implies, each behind a `suggestion:` finding. */
  suggestions: Suggestion[];
  /** A starter configuration, or its additions, when anything is suggested. */
  draft?: string;
}

type Config = Record<string, unknown>;

/** The targets a makefile defines, including several on one rule line. */
function makeTargets(text: string): Set<string> {
  const targets = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const rule = /^([^\s#:=][^:=]*?)\s*::?(?!=)/.exec(line);
    if (rule) for (const name of rule[1]?.split(/\s+/) ?? []) targets.add(name);
  }
  return targets;
}

type Problem = { severity: "error" | "warning" | "info"; message: string };

/** What the checks of one command line read from the repository. */
interface Context {
  root: string;
  scripts: Record<string, string> | null;
  tracked: Set<string>;
}

/**
 * What is wrong with a file a command names: missing, not a file, not
 * tracked (a fresh clone lacks it), or, run directly on POSIX, not executable.
 */
function fileProblems(name: string, ctx: Context, direct: boolean): Problem[] {
  const path = onDisk(ctx.root, name);
  if (!existsSync(path))
    return [{ severity: "error", message: `${name} does not exist` }];
  const stat = statSync(path);
  if (!stat.isFile())
    return [{ severity: "error", message: `${name} is not a file` }];
  if (direct && process.platform !== "win32" && (stat.mode & 0o111) === 0)
    return [{ severity: "error", message: `${name} is not executable` }];
  if (isAbsolute(name)) return [];
  const { untracked, unsure } = trackedNeeds(ctx.root, name, ctx.tracked);
  const which = untracked.map((reached) => reached.join(" or ")).join(", ");
  const messages = unsure.map(
    ({ reached, held }) =>
      `${name} reaches one of ${reached.join(" or ")}, the same file, and only ${held.join(" or ")} is tracked; which name the lookup took cannot be told, so a fresh clone may lack it`,
  );
  if (untracked.length > 0)
    messages.unshift(
      which === normalize(name).replaceAll("\\", "/")
        ? `${name} is not tracked, so a fresh clone lacks it`
        : `${name} reaches ${which}, which is not tracked, so a fresh clone lacks it`,
    );
  return messages.map((message) => ({ severity: "warning", message }));
}

/** What a missing package script costs: `target` is the script's name. */
function scriptProblems(target: string, ctx: Context): Problem[] {
  if (ctx.scripts === null)
    return [
      {
        severity: "error",
        message: `there is no package.json to define "${target}"`,
      },
    ];
  return Object.hasOwn(ctx.scripts, target)
    ? []
    : [
        {
          severity: "error",
          message: `package.json has no "${target}" script`,
        },
      ];
}

/** A first word that is not `run`, a script or a file: a runner command, or unknown. */
function bareRunnerProblems(
  program: string,
  target: string,
  ctx: Context,
): Problem[] {
  if (program === "npm")
    return NPM_SCRIPT_ALIASES.has(target) ? scriptProblems("test", ctx) : [];
  if (RUNNER_COMMANDS[program]?.has(target)) return [];
  return [
    {
      severity: "warning",
      message: `"${target}" is neither a package.json script nor a ${program} command this audit knows`,
    },
  ];
}

/** Whether `package.json` defines `target` as a script. */
function isScript(target: string, ctx: Context): boolean {
  return ctx.scripts !== null && Object.hasOwn(ctx.scripts, target);
}

/**
 * Whether a runner reads `target` as a file: a script defines no such name,
 * and only `bun` runs a file through `run` (npm, pnpm and yarn `run` name a
 * script).
 */
function runsFile(program: string, viaRun: boolean, target: string): boolean {
  return (
    (program === "bun" || !viaRun) &&
    (SCRIPT_FILE.test(target) || target.includes("/"))
  );
}

/** What a package runner (`bun`, `npm`, …) would fail to find here. */
function runnerProblems(
  program: string,
  operands: string[],
  ctx: Context,
): Problem[] {
  const viaRun = operands[0] === "run";
  const target = viaRun ? operands[1] : operands[0];
  if (target === undefined || isScript(target, ctx)) return [];
  if (runsFile(program, viaRun, target))
    return fileProblems(target, ctx, false);
  return viaRun
    ? scriptProblems(target, ctx)
    : bareRunnerProblems(program, target, ctx);
}

/** What `make` would fail to find here: every target operand must exist. */
function makeProblems(operands: string[], root: string): Problem[] {
  const targets = operands.filter((o) => !ASSIGNMENT.test(o));
  if (targets.length === 0) return [];
  const makefile = makefileOf(root);
  if (makefile === undefined)
    return [{ severity: "error", message: "there is no Makefile" }];
  const text = readFileSync(join(root, makefile), "utf8");
  const defined = makeTargets(text);
  // An included makefile may define it; only then is it a guess.
  const severity = /^-?include\s/m.test(text) ? "warning" : "error";
  return targets
    .filter((t) => !defined.has(t))
    .map((t) => ({ severity, message: `${makefile} has no "${t}" target` }));
}

/** Why one segment of a command line would not run here. */
function segmentProblems(segment: string[], ctx: Context): Problem[] {
  const words = commandWords(segment);
  if (typeof words !== "string") return programProblems(words, ctx);
  return [
    {
      severity: "info",
      message: `runs its command through \`${words}\`, so that command is unchecked`,
    },
  ];
}

/** Why the program and arguments of one segment would not run here. */
function programProblems(words: string[], ctx: Context): Problem[] {
  const [program, ...args] = words;
  if (program === undefined || BUILTINS.has(program)) return [];
  if (program.includes("/")) return fileProblems(program, ctx, true);
  const problems: Problem[] = [];
  if (!Bun.which(program))
    problems.push({
      severity: "warning",
      message: `${program} is not installed on this machine`,
    });
  if (!RUNNERS.has(program) && program !== "make") return problems;
  const elsewhere = args.find((a) => ELSEWHERE.has(a.split("=")[0] ?? ""));
  if (elsewhere !== undefined) {
    problems.push({
      severity: "info",
      message: `reads another directory or file (${elsewhere}), so whether its script or target exists is unchecked`,
    });
    return problems;
  }
  const operands = operandsOf(args);
  problems.push(
    ...(program === "make"
      ? makeProblems(operands, ctx.root)
      : runnerProblems(program, operands, ctx)),
  );
  return problems;
}

/**
 * Why a configured command would not run here: a placeholder left in, a
 * command line a shell refuses, a program or script file that does not exist
 * or cannot run, or a package script or make target the repository does not
 * define. A program missing from this machine's PATH is a warning only: CI or
 * a teammate may have it. What runs after a `cd` is reported unchecked, and so
 * is a whole line using shell syntax beyond plain words, quotes and `&&`,
 * `||`, `;` and `|`: checking a guess at what it runs would pass broken
 * commands and refuse working ones. A line a shell refuses is an error even
 * then, unless its syntax changes how quotes are read.
 */
export function commandProblems(command: string, root: string): Problem[] {
  if (/<[A-Za-z][^<>]*>/.test(command))
    return [{ severity: "error", message: "still holds a placeholder (<…>)" }];
  const { parts, syntax, unsupported, requoted } = scan(command);
  if (syntax !== null && !requoted)
    return [{ severity: "error", message: syntax }];
  if (unsupported !== null)
    return [
      {
        severity: "info",
        message: `uses shell syntax this audit does not parse (${unsupported}), so it is unchecked`,
      },
    ];
  if (syntax !== null) return [{ severity: "error", message: syntax }];
  const ctx: Context = {
    root,
    scripts: packageScripts(root),
    tracked: new Set(trackedFiles(root)),
  };
  const problems: Problem[] = [];
  for (const [i, part] of parts.entries()) {
    const words = commandWords(part.words);
    if (typeof words !== "string" && words[0] === "cd") {
      if (i < parts.length - 1)
        problems.push({
          severity: "info",
          message: `changes directory (${part.raw}), so what runs after it is unchecked`,
        });
      break;
    }
    problems.push(...segmentProblems(part.words, ctx));
  }
  return problems;
}

/** A configured command's problems, as findings at its path. */
function commandFindings(
  path: string,
  value: unknown,
  root: string,
): Finding[] {
  if (typeof value !== "string" || value.trim() === "") return [];
  return commandProblems(value, root).map((p) => ({
    id: `derivation:${path}`,
    severity: p.severity,
    message: `${path}: \`${value}\` ${p.message}`,
  }));
}

/** The derivation findings of one entry of a list field. */
function listEntryFindings(
  field: Field,
  entry: unknown,
  i: number,
  root: string,
): Finding[] {
  if (field.items === "command")
    return commandFindings(`${field.path}[${i}]`, entry, root);
  if (field.items === "path")
    return pathFindings(
      { ...field, exists: field.exists ?? "expected" },
      entry,
      root,
    );
  if (
    typeof field.items === "object" &&
    "fields" in field.items &&
    field.items.fields !== undefined &&
    isRecord(entry)
  ) {
    return Object.entries(field.items.fields).flatMap(([key, spec]) => {
      const type = typeof spec === "string" ? spec : spec.type;
      const at = `${field.path}[${i}].${key}`;
      if (type === "command") return commandFindings(at, entry[key], root);
      // A path inside a list entry names a file its readers need.
      if (type === "path")
        return pathFindings(
          { ...field, path: at, exists: "required" },
          entry[key],
          root,
          true,
        );
      return [];
    });
  }
  return [];
}

/** The derivation findings of one configured field. */
function fieldFindings(field: Field, value: unknown, root: string): Finding[] {
  if (field.type === "command") return commandFindings(field.path, value, root);
  if (field.type === "path") return pathFindings(field, value, root);
  if (field.type === "list" && Array.isArray(value))
    return value.flatMap((entry, i) =>
      listEntryFindings(field, entry, i, root),
    );
  return [];
}

function derivations(config: Config, schema: Schema, root: string): Finding[] {
  return schema.fields.flatMap((field) => {
    const value = at(config, field.path);
    return value === undefined || value === null
      ? []
      : fieldFindings(field, value, root);
  });
}

/** Rules that tie two fields together, which a per-field check cannot see. */
function crossFieldRules(config: Config): Finding[] {
  const findings: Finding[] = ciPolicyFindings(config);
  const pattern = at(config, "review.job_pattern");
  const reviewChecks = at(config, "review.required_checks");
  if (typeof pattern === "string" && pattern !== "") {
    try {
      reviewerSelection(pattern, texts(reviewChecks));
    } catch (e) {
      findings.push({
        id: "rule:review.job_pattern",
        severity: "error",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  const repoLabel = at(config, "review.repo_label");
  const repos = at(config, "review.taxonomy.repos");
  if (
    typeof repoLabel === "string" &&
    Array.isArray(repos) &&
    !repos.includes(repoLabel)
  )
    findings.push({
      id: "rule:review.repo_label",
      severity: "error",
      message: `review.repo_label ${repoLabel} is not one of review.taxonomy.repos`,
    });
  findings.push(...reviewerEvidenceRule(config));
  findings.push(...sizePointsFindings(config));
  findings.push(...workBatchSizesFindings(config), ...trustedFit(config));
  return findings;
}

/**
 * A `work_batch` section without `sizes`: work-batch then knows only the
 * batchable sizes and `review.taxonomy.sizes`, so a larger size label the
 * repository never lists is not recognised beside a batchable one.
 */
function workBatchSizesFindings(config: Config): Finding[] {
  if (at(config, "work_batch") === undefined) return [];
  // A null `sizes` reads as unset, so it leaves the same gap.
  if (at(config, "work_batch.sizes") != null) return [];
  return [
    {
      id: "rule:work_batch.sizes",
      severity: "warning",
      message:
        "work_batch is configured without work_batch.sizes: list every size label, batchable or not, or an issue carrying a batchable size beside an unlisted larger one is batched, and no labelling gaps are reported",
    },
  ];
}

/** A newer plugin installed than this session runs: the audit would judge with old criteria. */
function staleSession(): Finding[] {
  const installed = installedPlugin();
  if (!installed.ok)
    return [
      {
        id: "unchecked:newer-plugin-installed",
        severity: "info",
        message: `where the Jig plugin is installed is unknown (${installed.reason}), so whether a newer one is installed than this session runs is unchecked`,
      },
    ];
  const newer = newerInstalledVersion(installed.value);
  if (newer === null) return [];
  return [
    {
      id: "fact:newer-plugin-installed",
      severity: "warning",
      message: `this session runs plugin ${pluginVersion()}, but ${newer} is installed: a session keeps the version it started with, so start a new session to audit with ${newer}`,
    },
  ];
}

/** What classic branch protection says about a branch. */
type Classic = "protected" | "unprotected" | "unknown";

/**
 * Add the checks classic branch protection requires to `required`, and say
 * whether the branch has classic protection at all; unknown when that could
 * not be read.
 */
async function classicProtection(
  slug: string,
  base: string,
  root: string,
  required: Set<string>,
  report: FitReport,
): Promise<Classic> {
  const protection = await ghCall(
    ["api", `repos/${slug}/branches/${base}/protection`],
    { cwd: root },
  );
  if (protection.code !== 0) {
    if (/not protected/i.test(protection.stderr)) return "unprotected";
    // Reading protection needs admin rights; the branch itself tells any
    // reader whether it is protected at all.
    const branch = await ghJson(
      ["api", `repos/${slug}/branches/${base}`],
      root,
    );
    return branch.ok &&
      (branch.value as { protected?: unknown }).protected === false
      ? "unprotected"
      : "unknown";
  }
  let p: unknown;
  try {
    p = JSON.parse(protection.stdout);
  } catch (error) {
    report.facts.branch_protection_error = String(error);
    return "unknown";
  }
  if (!isRecord(p)) return "unknown";
  for (const check of protectionChecks(p.required_status_checks))
    required.add(check);
  const reviews = isRecord(p.required_pull_request_reviews)
    ? p.required_pull_request_reviews.required_approving_review_count
    : undefined;
  report.facts.required_reviews = String(
    typeof reviews === "number" ? reviews : 0,
  );
  return "protected";
}

/** The check names a protection's `required_status_checks` lists, old and new form. */
function protectionChecks(status: unknown): string[] {
  if (!isRecord(status)) return [];
  const contexts = Array.isArray(status.contexts) ? status.contexts : [];
  const checks = Array.isArray(status.checks) ? status.checks : [];
  return [
    ...contexts.filter((c): c is string => typeof c === "string"),
    ...checks
      .map((c) => (isRecord(c) ? c.context : undefined))
      .filter((c): c is string => typeof c === "string"),
  ];
}

/**
 * Add the checks the branch's rulesets require to `required`, and return how
 * many ruleset rules apply to the branch; null when the rulesets could not be
 * read.
 */
async function rulesetChecks(
  slug: string,
  base: string,
  root: string,
  required: Set<string>,
): Promise<number | null> {
  const rules = await ghJson(
    ["api", `repos/${slug}/rules/branches/${base}`],
    root,
  );
  if (!rules.ok || !Array.isArray(rules.value)) return null;
  for (const rule of rules.value as {
    type?: string;
    parameters?: { required_status_checks?: { context: string }[] };
  }[])
    if (rule.type === "required_status_checks")
      for (const c of rule.parameters?.required_status_checks ?? [])
        required.add(c.context);
  return rules.value.length;
}

/**
 * The checks the integration branch requires: classic protection and
 * rulesets both count. A branch with neither is reported as unprotected,
 * apart from one protected without a required check.
 */
async function requiredChecks(
  slug: string,
  base: string,
  root: string,
  report: FitReport,
): Promise<{ required: Set<string>; findings: Finding[] }> {
  const required = new Set<string>();
  const classic = await classicProtection(slug, base, root, required, report);
  const rules = await rulesetChecks(slug, base, root, required);
  if (classic === "unknown" || rules === null) {
    report.facts.branch_protection =
      "unchecked: protection or rulesets could not be read";
    return { required, findings: [] };
  }
  if (required.size > 0) {
    report.facts.branch_protection = `requires ${[...required].join(", ")}`;
    return { required, findings: [] };
  }
  const unprotected = classic === "unprotected" && rules === 0;
  report.facts.branch_protection = unprotected
    ? "none: no branch protection and no ruleset"
    : "requires no checks";
  return {
    required,
    findings: [
      {
        id: "fact:no-required-checks",
        severity: "info",
        message: unprotected
          ? `${base} is unprotected (no branch protection and no ruleset), so it requires no status checks: a failing gate does not block a merge, and a push can land on it without a pull request`
          : `${base} is protected but requires no status checks: a failing gate does not block a merge`,
      },
    ],
  };
}

/** A required check that ran on none of the recent merged pull requests. */
function checksThatNeverRan(checks: string[], pulls: Pull[]): Finding[] {
  const ran = new Set(
    pulls.flatMap((p) =>
      (p.statusCheckRollup ?? []).map((c) => c.name ?? c.context ?? ""),
    ),
  );
  return checks
    .filter((check) => !ran.has(check))
    .map((check) => ({
      id: `derivation:required-check:${check}`,
      severity: "error",
      message: `required check "${check}" ran on none of the last ${pulls.length} merged pull requests: it was renamed, or merges go around it`,
    }));
}

/** Record `suggestions` on the report, and the finding each one makes. */
function offer(report: FitReport, suggestions: Suggestion[]): Finding[] {
  report.suggestions.push(...suggestions);
  return suggestions.map((s) => ({
    id: suggestionId(s),
    severity: "suggestion",
    message: s.message,
  }));
}

/** Declared review bots that never reviewed, or, with none declared, likely ones. */
async function reviewBotFindings(
  config: Config,
  pulls: Pull[],
  root: string,
  report: FitReport,
): Promise<Finding[]> {
  const authors = reviewerCounts(pulls);
  const findings: Finding[] = texts(at(config, "review.bots"), "login")
    .filter((bot) => !authors.has(normalLogin(bot)))
    .map((bot) => ({
      id: `contradiction:review.bots:${bot}`,
      severity: "warning",
      message: `review.bots names ${bot}, which reviewed or commented on none of the last ${pulls.length} merged pull requests`,
    }));
  if (botsSupplied(config)) return findings;
  const { found, unconfirmed } = await reviewBots(pulls, root);
  const bots = found.map((bot) =>
    suggest(
      bot,
      `${bot.evidence.join("; ")}: list it in review.bots to enable held-reply chat transparency when Jig recognises the bot's finding format`,
      { key: bot.login },
    ),
  );
  const unchecked = unconfirmed.map(
    ({ login, evidence }): Finding => ({
      id: `unchecked:review.bots:${login}`,
      severity: "info",
      message: `${evidence}, but whether it is a bot could not be read, so the login review.bots needs is unchecked: no value is suggested`,
    }),
  );
  return [...findings, ...offer(report, bots), ...unchecked];
}

/** What the recent merged pull requests show: required checks and reviewers. */
async function mergedPullFindings(
  config: Config,
  root: string,
  base: string,
  required: Set<string>,
  report: FitReport,
  state: ForgeState,
): Promise<Finding[]> {
  const pulls = await mergedPulls(base, root);
  state.pulls = pulls;
  if (pulls === null)
    return [
      {
        id: "unchecked:merged-pulls",
        severity: "info",
        message:
          "recent merged pull requests could not be read: whether required checks run is unchecked",
      },
    ];
  if (pulls.length === 0)
    return [
      {
        id: "unchecked:merged-pulls",
        severity: "info",
        message: `no pull request has merged into ${base} yet: whether required checks run, and who reviews, is unchecked`,
      },
    ];
  const declared = at(config, "ci.required_checks");
  const checks = Array.isArray(declared) ? texts(declared) : [...required];
  return [
    ...checksThatNeverRan(checks, pulls),
    ...(await reviewBotFindings(config, pulls, root, report)),
    ...reviewerFindings(config, pulls),
  ];
}

/** Whether the open pull requests and the repository fit `pull_requests.stacking`. */
async function stackingFindings(
  config: Config,
  root: string,
  base: string,
  repo: ForgeRepo,
  report: FitReport,
): Promise<Finding[]> {
  const pulls = await openPulls(root);
  if (pulls === null)
    return [
      {
        id: "unchecked:open-pulls",
        severity: "info",
        message: "open pull requests could not be read: stacking is unchecked",
      },
    ];
  const findings: Finding[] = [];
  const { stacked, unresolved } = stackedPulls(pulls, base);
  report.facts.stacked_open_pulls = String(stacked.length);
  if (unresolved.length > 0) {
    report.facts.stacked_open_pulls = `at least ${stacked.length}`;
    findings.push({
      id: "unchecked:stacked-open-pulls",
      severity: "info",
      message: `only ${OPEN_PULL_LIMIT} open pull requests were read, and ${unresolved.length} of them are based on a branch none of those is: whether they are stacked is unchecked`,
    });
  }
  const declaredStacking = at(config, "pull_requests.stacking");
  const stacking =
    typeof declaredStacking === "string" ? declaredStacking : "none";
  if (stacking === "none" && stacked.length > 0)
    findings.push(
      ...stackedWithoutStacking(declaredStacking, base, stacked, report),
    );
  if (stacking === "branch" && repo.deleteBranchOnMerge === false)
    findings.push({
      id: "contradiction:delete-branch-on-merge",
      severity: "warning",
      message:
        "pull_requests.stacking is branch, but the repository keeps head branches after merging, so GitHub does not retarget the layer above a merged one",
    });
  return findings;
}

/**
 * Open pull requests stacked while `pull_requests.stacking` reads as none: a
 * warning when the file says none, and a suggested value when it says nothing.
 */
function stackedWithoutStacking(
  declared: unknown,
  base: string,
  stacked: OpenPull[],
  report: FitReport,
): Finding[] {
  const finding = {
    id: "contradiction:pull_requests.stacking",
    message: `${stacked.length} open pull request(s) are based on another open pull request's branch, not ${base} (${stacked
      .slice(0, 5)
      .map((p) => `#${p.number} → ${p.baseRefName}`)
      .join(", ")}), but pull_requests.stacking is ${
      declared === undefined ? "unset (none)" : "none"
    }: declare native or branch, or stop stacking`,
  };
  if (declared !== undefined) return [{ ...finding, severity: "warning" }];
  return offer(report, [stackingSuggestion(base, stacked, finding)]);
}

/**
 * The integration branch: the declared one, else the forge's default branch,
 * else the clone's origin/HEAD. The forge's answer is current, while
 * origin/HEAD is set at clone time and moves only when asked to, so a clone
 * whose origin/HEAD names another branch is warned.
 */
function forgeBase(
  repo: ForgeRepo,
  report: FitReport,
): { base: string | null; findings: Finding[] } {
  const current = report.facts.integration_branch ?? null;
  const source = report.facts.integration_branch_source;
  const forgeDefault = repo.defaultBranchRef?.name;
  if (source === "repository.base_branch" || !forgeDefault)
    return { base: current, findings: [] };
  report.facts.integration_branch = forgeDefault;
  report.facts.integration_branch_source = "the forge's default branch";
  if (source !== "origin/HEAD" || current === forgeDefault)
    return { base: forgeDefault, findings: [] };
  return {
    base: forgeDefault,
    findings: [
      {
        id: "fact:origin-head-differs",
        severity: "warning",
        message: `this clone's origin/HEAD names ${current}, but the forge's default branch is ${forgeDefault}: the audit uses ${forgeDefault}. Run \`git remote set-head origin --auto\` so the clone agrees, or set repository.base_branch: ${current} if that is the integration branch`,
      },
    ],
  };
}

/** What the forge checks learnt that the later checks read. */
interface ForgeState {
  /** The checks the integration branch requires; null when unread. */
  required: Set<string> | null;
  /** The recent merged pull requests; null when unread. */
  pulls: Pull[] | null;
}

async function forgeChecks(
  config: Config,
  root: string,
  report: FitReport,
  state: ForgeState,
): Promise<Finding[]> {
  const view = await forgeRepo(root);
  if (!view.ok) {
    report.forge = "unchecked";
    return [
      {
        id: "unchecked:forge",
        severity: "info",
        message: `the forge could not be read (${view.reason.split("\n")[0]}): branch protection, required checks, open pull requests and labels are unchecked`,
      },
    ];
  }
  report.forge = "checked";
  const repo = view.value;
  const slug = repo.nameWithOwner;
  report.facts.repository = slug;
  const { base, findings: baseFindings } = forgeBase(repo, report);
  if (base === null) return baseFindings;
  const { required, findings } = await requiredChecks(slug, base, root, report);
  if (!report.facts.branch_protection?.startsWith("unchecked"))
    state.required = required;
  // In this order: each reading's suggestions join the report as it runs.
  const merged = await mergedPullFindings(
    config,
    root,
    base,
    required,
    report,
    state,
  );
  const stacking = await stackingFindings(config, root, base, repo, report);
  const labels = await policyFindings(config, root, slug);
  return [
    ...baseFindings,
    ...findings,
    ...merged,
    ...stacking,
    ...labels,
    ...offer(report, repoSlugSuggestion(config, repo)),
  ];
}

/**
 * Ask the tracker the configuration selects whether it answers for the
 * audited repository: its credential and its team or repository, never an
 * issue, whose contents are no part of reachability. The configuration is
 * `file` merged with this machine's user file and environment, as the skills
 * read it; one that sets no `issue_tracker` section is probed too: it runs on
 * the default adapter, which derives its repository from `root`'s `origin`.
 */
async function trackerCheck(
  file: string,
  configured: boolean,
  root: string,
): Promise<Finding[]> {
  if (!configured) return [];
  let config: Config | undefined;
  try {
    const text = readFileSync(file, "utf8");
    config = layeredConfig(root, process.env, text).values;
    const trackerConfig = parseTrackerConfig(config);
    if (!trackerProbeable(trackerConfig)) return [];
    const tracker = openTracker(trackerConfig, root);
    await reachTracker(tracker);
    return await trackerFindings(tracker);
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return [
      {
        id: "derivation:issue_tracker",
        severity: "error",
        message:
          config === undefined
            ? `the tracker is unchecked: the configuration the skills read cannot be loaded, so every skill here refuses to run (${reason})`
            : `the ${String(at(config, "issue_tracker.adapter") ?? "github")} tracker cannot be reached: ${reason}`,
      },
    ];
  }
}

/**
 * With no gate command set, the one the repository's shape names
 * (`gateCommand` in the detector).
 */
function gateFindings(
  config: Config,
  root: string,
  files: string[],
  report: FitReport,
): Finding[] {
  if (at(config, "gates.command") !== undefined) return [];
  const gate = gateCommand(root, files);
  if (gate === null)
    return [
      {
        id: "suggestion:gates.command",
        severity: "suggestion",
        message:
          "no single command runs the repository's checks: add one and set gates.command to it (resolve-review-comments requires it)",
      },
    ];
  return offer(report, [
    suggest(
      gate,
      gate.unsettled === undefined
        ? `set gates.command: ${gate.value}, the repository's whole local check, so the review and CI skills run it before every push`
        : `${gate.value} is the repository's check, but ${gate.unsettled}: set gates.command to the command that runs all of what CI runs, since ${gate.value} alone may run less`,
    ),
  ]);
}

/** The settings the repository's own files suggest. */
function suggestions(
  config: Config,
  root: string,
  files: string[],
  report: FitReport,
): Finding[] {
  return [
    ...offer(report, catalogSuggestion(config, files)),
    ...gateFindings(config, root, files, report),
  ];
}

function integrationBranch(
  config: Config,
  root: string,
  report: FitReport,
): Finding[] {
  const declared = at(config, "repository.base_branch");
  const hasOrigin =
    run("git", ["remote", "get-url", "origin"], { cwd: root }).code === 0;
  if (typeof declared === "string" && declared !== "") {
    report.facts.integration_branch = declared;
    report.facts.integration_branch_source = "repository.base_branch";
    if (!hasOrigin)
      return [
        {
          id: "unchecked:repository.base_branch",
          severity: "info",
          message: `the clone has no origin remote, so whether ${formatDisplayValue(declared)} exists there is unchecked`,
        },
      ];
    const found = run(
      "git",
      ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${declared}`],
      { cwd: root },
    );
    return found.code === 0
      ? []
      : [
          {
            id: "derivation:repository.base_branch",
            severity: "error",
            message: `repository.base_branch is ${formatDisplayValue(declared)}, but origin has no such branch (fetch, or correct the name)`,
          },
        ];
  }
  const head = originHead(root);
  if (head !== null) {
    report.facts.integration_branch = head.value;
    report.facts.integration_branch_source = "origin/HEAD";
  }
  return [];
}

/** The configuration file of the `groundwork` plugin, which Jig's skills do not read. */
const LEGACY_OVERLAY = ".config/groundwork-overlay.yaml";

/**
 * The `groundwork` plugin's names, which no Jig skill reads, each with what
 * replaces it.
 */
const LEGACY_NAMES: [RegExp, string, string][] = [
  [/\/groundwork:/, "/groundwork:", "change `/groundwork:` to `/jig:`"],
  [
    /groundwork@groundwork/,
    "groundwork@groundwork",
    "change `groundwork@groundwork` to `jig@jig`",
  ],
  [
    /\.groundwork\//,
    ".groundwork/",
    "remove what refers to `.groundwork/`, the per-worktree installer's folder",
  ],
  [/GROUNDWORK_/, "GROUNDWORK_", "rename `GROUNDWORK_*` variables to `JIG_*`"],
];

/** Tracked files that instruct agents or configure tools, where the old names would matter. */
function scansForLegacyNames(file: string): boolean {
  if (file === LEGACY_OVERLAY || file === RECORD_RELPATH) return false;
  return (
    /(^|\/)(AGENTS|CLAUDE)\.md$/i.test(file) ||
    /^\.(claude|agents|cursor|config)\//.test(file) ||
    /^\.(cursorrules|mcp\.json)$/.test(file) ||
    /^\.github\/(copilot-instructions\.md$|instructions\/)/.test(file) ||
    /^\.?mise\.toml$/.test(file)
  );
}

/** A leftover overlay of the `groundwork` plugin, and the old names tracked files still use. */
function legacyFindings(
  root: string,
  files: string[],
  configured: boolean,
): Finding[] {
  const findings: Finding[] = [];
  if (existsSync(join(root, LEGACY_OVERLAY)))
    findings.push(
      configured
        ? {
            id: "legacy-overlay",
            severity: "warning",
            message: `${LEGACY_OVERLAY} is the former groundwork plugin's file, which no Jig skill reads, beside ${OVERLAY_RELPATH}: move any value ${OVERLAY_RELPATH} lacks into it, then \`git rm ${LEGACY_OVERLAY}\``,
          }
        : {
            id: "legacy-overlay",
            severity: "error",
            message: `${LEGACY_OVERLAY} is the former groundwork plugin's file, which no Jig skill reads, so the repository runs unconfigured: \`git mv ${LEGACY_OVERLAY} ${OVERLAY_RELPATH}\`, then run this check again for the fields that changed`,
          },
    );
  for (const file of files.filter(scansForLegacyNames)) {
    const finding = legacyReference(root, file);
    if (finding !== null) findings.push(finding);
  }
  return findings;
}

/** The lines of one tracked file that use the `groundwork` plugin's names, as a finding. */
function legacyReference(root: string, file: string): Finding | null {
  const path = join(root, file);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 1_000_000) return null;
  const text = readFileSync(path, "utf8");
  if (text.includes("\0")) return null;
  const at: number[] = [];
  const used = new Set<number>();
  for (const [i, line] of text.split("\n").entries()) {
    const hits = LEGACY_NAMES.flatMap(([pattern], n) =>
      pattern.test(line) ? [n] : [],
    );
    if (hits.length === 0) continue;
    at.push(i + 1);
    for (const n of hits) used.add(n);
  }
  if (at.length === 0) return null;
  const kinds = [...used].sort().map((n) => LEGACY_NAMES[n]);
  const shown = at.slice(0, 10).map((line) => `${file}:${line}`);
  return {
    id: `legacy-reference:${file}`,
    severity: "warning",
    message: `${shown.join(", ")}${at.length > 10 ? ` and ${at.length - 10} more` : ""} name${at.length === 1 ? "s" : ""} the former groundwork plugin (${kinds.map((k) => `\`${k?.[1]}\``).join(", ")}), which nothing reads any more: ${kinds.map((k) => k?.[2]).join("; ")} (plugin README, "Moving from the groundwork plugin")`,
  };
}

/** What replaces each field the `groundwork` overlay used that Jig does not know. */
const LEGACY_FIELDS: Record<string, string> = {
  schema_version:
    "it versioned that file's format, and Jig's file has no version, so dropping it is safe",
  repo_label: "Jig reads it as review.repo_label; move it there",
  rules:
    "no Jig skill reads it, so dropping it changes nothing a skill does; keep any rule agents need in the repository's instructions (AGENTS.md)",
  harness:
    "no Jig skill reads it; the tools a skill needs beyond git, gh and bun go into permissions.allow in .claude/settings.json, after which dropping it is safe",
  "review.dormant_check_pattern":
    "drive-pr waits for an AI reviewer only when review.reviewer_app or review.reviewer_check_pattern names one, so a dormant check needs no pattern; dropping it is safe",
  "issue_tracker.system": "Jig reads it as issue_tracker.adapter; rename it",
};

/** Unknown-field findings for a field the `groundwork` overlay used, told what replaces it. */
function legacyFields(findings: Finding[]): Finding[] {
  return findings.map((finding) => {
    const path = finding.id.startsWith("unknown:")
      ? finding.id.slice("unknown:".length)
      : undefined;
    const note = path === undefined ? undefined : LEGACY_FIELDS[path];
    return note === undefined
      ? finding
      : {
          ...finding,
          message: `${finding.message} It is left from the former groundwork overlay: ${note}.`,
        };
  });
}

/**
 * `.context/` not ignored by git. A drive keeps working files there and
 * excludes it only in its own clone; elsewhere they read as untracked.
 */
function contextDirFindings(root: string): Finding[] {
  const probe = run("git", ["check-ignore", "-q", ".context/jig-probe"], {
    cwd: root,
  });
  if (probe.code === 0) return [];
  if (probe.code !== 1)
    return [
      {
        id: "unchecked:context-dir-not-ignored",
        severity: "info",
        message: `whether git ignores .context/ could not be read (${(probe.stderr.trim().split("\n")[0] ?? "") || `exit ${probe.code}`}), so it is unchecked`,
      },
    ];
  return [
    {
      id: "context-dir-not-ignored",
      severity: "warning",
      message:
        "git does not ignore .context/: a drive keeps working files there and excludes the folder only in the clone it runs in, so elsewhere they are untracked files that stop a push or a clean-tree check. Add `.context/` to .gitignore",
    },
  ];
}

/**
 * Where a slash command in `issue_tracker.file_command` resolves: a command
 * or skill the repository tracks, or a skill of this plugin. Another
 * plugin's command is out of the audit's sight, so it is unchecked; a
 * command line that is not a slash command is an instruction no skill runs.
 */
function fileCommandFindings(config: Config, files: string[]): Finding[] {
  const value = at(config, "issue_tracker.file_command");
  if (typeof value !== "string") return [];
  const name = /^\/([A-Za-z0-9_.:-]+)/.exec(value.trim())?.[1];
  if (name === undefined) return [];
  const [plugin, command] = name.includes(":")
    ? (name.split(":", 2) as [string, string])
    : [undefined, name];
  if (plugin !== undefined && plugin !== "jig")
    return [
      {
        id: "unchecked:issue_tracker.file_command",
        severity: "info",
        message: `issue_tracker.file_command names /${name}, a command of the ${plugin} plugin, which this audit cannot see: whether it exists is unchecked`,
      },
    ];
  const places =
    plugin === "jig"
      ? []
      : [
          `.claude/commands/${command}.md`,
          `.claude/skills/${command}/SKILL.md`,
          `.agents/skills/${command}/SKILL.md`,
        ];
  // A bare name runs a plugin's skill too, when nothing else has the name.
  const installed = installedPlugin();
  const jigSkill =
    installed.ok &&
    existsSync(join(installed.value, "skills", command, "SKILL.md"));
  const found =
    jigSkill ||
    (plugin === undefined &&
      files.some(
        (f) =>
          places.includes(f) ||
          (f.startsWith(".claude/commands/") && f.endsWith(`/${command}.md`)),
      ));
  if (found) return [];
  if (!installed.ok)
    return [
      {
        id: "unchecked:issue_tracker.file_command",
        severity: "info",
        message: `issue_tracker.file_command names /${name}, and where the Jig plugin is installed is unknown (${installed.reason}): whether it is one of the plugin's skills is unchecked`,
      },
    ];
  return [
    {
      id: "derivation:issue_tracker.file_command",
      severity: "warning",
      message: `issue_tracker.file_command is \`${value}\`, but /${name} resolves to ${
        plugin === "jig"
          ? "no skill of this plugin"
          : `nothing the repository tracks (${places.join(", ")}) and no skill of this plugin`
      }: unless every machine that works here installs it (a user command, or another plugin's skill), an agent told to file an issue with it cannot. Add that command to the repository, or set the field to one that exists`,
    },
  ];
}

/** Programs an agent running the skills is already allowed to run. */
const PREAPPROVED = new Set(["git", "gh", "bun", ...BUILTINS]);

/**
 * Whether a Claude Code permission rule allows `command`: `Bash`, `Bash(*)`,
 * a prefix rule (`Bash(pnpm:*)`, `Bash(pnpm *)`) or the exact command.
 */
function allows(rule: string, command: string): boolean {
  if (rule === "Bash") return true;
  const spec = /^Bash\((.*)\)$/.exec(rule)?.[1];
  if (spec === undefined) return false;
  if (spec.endsWith(":*")) {
    const prefix = spec.slice(0, -2);
    return command === prefix || command.startsWith(`${prefix} `);
  }
  if (spec.endsWith("*")) return command.startsWith(spec.slice(0, -1));
  return command === spec;
}

/**
 * With `.claude/settings.json` present, the programs of `gates.command` its
 * permissions do not allow: an agent running the gates is asked each time.
 */
function gatePermissionFindings(config: Config, root: string): Finding[] {
  const command = at(config, "gates.command");
  const path = join(root, ".claude", "settings.json");
  if (typeof command !== "string" || !existsSync(path)) return [];
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    return [
      {
        id: "unchecked:permissions.gates",
        severity: "info",
        message: `.claude/settings.json is not valid JSON (${String(error)}), so whether it allows the gate command is unchecked`,
      },
    ];
  }
  const permissions = isRecord(settings) ? settings.permissions : undefined;
  const allow = texts(isRecord(permissions) ? permissions.allow : undefined);
  const programs = new Set<string>();
  for (const segment of commandSegments(command)) {
    const words = commandWords(segment);
    const program = typeof words === "string" ? undefined : words[0];
    if (program === undefined || PREAPPROVED.has(program)) continue;
    const text = withoutAssignments(segment).join(" ");
    if (!allow.some((rule) => allows(rule, text))) programs.add(program);
  }
  if (programs.size === 0) return [];
  const rules = [...programs].map((p) => `"Bash(${p} *)"`);
  return [
    {
      id: "suggestion:permissions.gates",
      severity: "suggestion",
      message: `.claude/settings.json does not allow ${[...programs].map((p) => `\`${p}\``).join(", ")}, which gates.command (\`${command}\`) runs, so an agent running the gates is asked for permission each time: add ${rules.join(", ")} to permissions.allow`,
    },
  ];
}

/** The audit record at `recordPath`, or null when there is none. */
function auditRecord(recordPath: string): AuditRecord | null {
  if (!existsSync(recordPath)) return null;
  return parseRecord(readFileSync(recordPath, "utf8"), recordPath);
}

function declinedRefs(
  recordPath: string,
): Map<
  string,
  { reason: string; revisit_when: string; revisit_after?: string }
> {
  const refs = new Map<
    string,
    { reason: string; revisit_when: string; revisit_after?: string }
  >();
  const record = auditRecord(recordPath);
  if (record === null) return refs;
  for (const d of record.declined)
    for (const ref of d.refs)
      if (ref.startsWith("config/")) refs.set(ref.slice("config/".length), d);
  return refs;
}

export async function configFit(opts: {
  root: string;
  file: string;
  offline: boolean;
  recordPath: string;
}): Promise<FitReport> {
  // Resolved against the working directory the file is read from.
  const absolute = resolve(opts.file);
  const inRoot = relative(opts.root, absolute);
  const report: FitReport = {
    // Relative to the repository when inside it, else absolute: a report is
    // shared, and the auditor's own folders are not part of it.
    file:
      inRoot === ".." || inRoot.startsWith(`..${sep}`) || isAbsolute(inRoot)
        ? absolute
        : inRoot,
    configured: existsSync(opts.file),
    forge: opts.offline ? "offline" : "unchecked",
    facts: {},
    findings: [],
    declined: [],
    suggestions: [],
  };
  const schema = loadSchema();
  let config: Config = {};
  if (report.configured) {
    config = readConfigFile(opts.file) ?? {};
    report.findings.push(...legacyFields(checkConfig(config, schema)));
    report.findings.push(...skillValidation(config, opts.file, opts.root));
    report.findings.push(...guidanceFindings(config, opts.root));
    report.findings.push(...crossFieldRules(config));
    report.findings.push(...derivations(config, schema, opts.root));
  } else
    report.findings.push({
      id: "missing-file",
      severity: "info",
      message: `no ${OVERLAY_RELPATH}: drive-pr, the pull-request policy and the procedure skills run on their defaults; resolve-review-comments and do-item's tracker scripts refuse to run`,
    });
  report.findings.push(...machineLayers(config, schema));
  report.findings.push(...staleSession());
  const files = trackedFiles(opts.root);
  report.findings.push(...fileFindings(config, files, opts, report));
  report.findings.push(...legacyFindings(opts.root, files, report.configured));
  report.findings.push(...contextDirFindings(opts.root));
  report.findings.push(...integrationBranch(config, opts.root, report));
  const state: ForgeState = { required: null, pulls: null };
  if (!opts.offline) {
    report.findings.push(
      ...(await forgeChecks(config, opts.root, report, state)),
    );
    report.findings.push(
      ...(await trackerCheck(opts.file, report.configured, opts.root)),
    );
  } else
    report.findings.push({
      id: "unchecked:offline",
      severity: "info",
      message:
        "offline: branch protection, required checks, pull requests, labels and the tracker are unchecked",
    });
  if (report.facts.integration_branch === undefined)
    report.findings.push(unknownIntegrationBranch(opts.root, report));
  else report.findings.push(...behindIntegrationBranch(opts.root, report));
  report.findings.push(
    ...titlePatternFindings(config, opts.root, report.facts.integration_branch),
  );
  report.findings.push(
    ...offer(
      report,
      trackerTeamSuggestion(
        config,
        issueKeySources(
          opts.root,
          report.facts.integration_branch,
          state.pulls,
        ),
      ),
    ),
  );
  report.findings.push(...suggestions(config, opts.root, files, report));
  if (report.configured)
    report.findings.push(
      ...fileCommandFindings(config, files),
      ...gateCiFindings(config, opts.root, files, state.required),
      ...gatePermissionFindings(config, opts.root),
    );
  report.profile_facts = profileFacts(
    opts.root,
    files,
    Temporal.Now.instant(),
    auditRecord(opts.recordPath)?.profile,
  );
  Object.assign(report.facts, profileFactLines(report.profile_facts));
  applyDeclines(report, opts.recordPath);
  const draft = draftConfig(
    suggestedFacts(report.suggestions),
    schema,
    report.configured ? config : null,
  );
  if (draft !== undefined) report.draft = draft;
  return report;
}

/** Why the integration branch is unknown: unchecked, or an error when it could have been read. */
function unknownIntegrationBranch(root: string, report: FitReport): Finding {
  if (run("git", ["remote", "get-url", "origin"], { cwd: root }).code !== 0)
    return {
      id: "unchecked:integration-branch",
      severity: "info",
      message:
        "the clone has no origin remote, so the integration branch is unchecked",
    };
  if (report.forge !== "checked")
    return {
      id: "unchecked:integration-branch",
      severity: "info",
      message:
        "the clone has no origin/HEAD and the forge was not read, so the integration branch is unchecked",
    };
  return {
    id: "derivation:integration-branch",
    severity: "error",
    message:
      "the integration branch is unknown: set repository.base_branch, or give this clone an origin/HEAD (git remote set-head origin --auto)",
  };
}

/**
 * Move the findings the audit record declines to `declined`, and drop their
 * suggestions, so the starter configuration leaves them out too.
 */
function applyDeclines(report: FitReport, recordPath: string): void {
  const declined = declinedRefs(recordPath);
  const date = today();
  report.findings = report.findings.filter((finding) => {
    const entry = declined.get(finding.id);
    if (
      finding.severity === "error" ||
      !entry ||
      (entry.revisit_after && entry.revisit_after <= date)
    )
      return true;
    report.declined.push({
      finding,
      reason: entry.reason,
      revisit_when: entry.revisit_when,
    });
    return false;
  });
  const kept = new Set(report.findings.map((f) => f.id));
  report.suggestions = report.suggestions.filter((s) =>
    kept.has(suggestionId(s)),
  );
}

/** What `--draft` prints when the repository implies nothing to add. */
export const NOTHING_TO_SUGGEST =
  "Nothing to suggest: the configuration already holds every value the repository implies.";

const USAGE =
  "usage: config-fit.ts [--offline] [--json | --draft] [--record <path>]";

interface Options {
  offline: boolean;
  output: "markdown" | "json" | "draft";
  recordPath?: string | undefined;
}

/** The command line's options, or what is wrong with it. */
function parseArgs(argv: string[]): Options | string {
  const options: Options = { offline: false, output: "markdown" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--offline") options.offline = true;
    else if (
      (arg === "--json" || arg === "--draft") &&
      options.output === "markdown"
    )
      options.output = arg === "--json" ? "json" : "draft";
    else if (arg === "--record" && argv[i + 1] !== undefined)
      options.recordPath = argv[++i];
    else return `unexpected argument ${arg}`;
  }
  return options;
}

async function main(argv = process.argv.slice(2)): Promise<number> {
  const options = parseArgs(argv);
  if (typeof options === "string") {
    console.error(`${options}\n${USAGE}`);
    return 2;
  }
  const root = consumerRoot();
  const report = await configFit({
    root,
    file: overlayPath(),
    offline: options.offline,
    recordPath: options.recordPath ?? join(root, RECORD_RELPATH),
  });
  if (options.output === "draft") {
    process.stdout.write(report.draft ?? `${NOTHING_TO_SUGGEST}\n`);
    return 0;
  }
  console.log(options.output === "json" ? formatJson(report) : render(report));
  return report.findings.some((f) => f.severity === "error") ? 1 : 0;
}

/** The script as `jig skill` and this file run it: its exit code, with what stopped it already reported. */
export async function command(): Promise<number> {
  try {
    return await main();
  } catch (error) {
    console.error(`ERROR: ${error instanceof Error ? error.message : error}`);
    return 2;
  }
}

if (import.meta.main) process.exitCode = await command();
