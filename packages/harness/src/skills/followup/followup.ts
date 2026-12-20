/**
 * The follow-up's protocol: what a pass after a merge (or a preview before
 * it) does in the same order whatever repository it runs in.
 *
 * Usage:
 *   jig skill followup followup facts <PR>
 *   jig skill followup followup arms [--pr <n>] [--json]
 *   jig skill followup followup item <issue.json>... [--pr <n>]
 *   jig skill followup followup references [--pr <n>]
 *   jig skill followup followup record <arm> <owed|not-owed|pending|unread> --evidence <text> [--item <ref>]... [--pr <n>]
 *   jig skill followup followup check <arm> [--pr <n>]
 *   jig skill followup followup instructions <arm> [--pr <n>]
 *   jig skill followup followup guard <PR> --comment <marker> [--repo owner/name]
 *   jig skill followup followup settle [--pr <n>] [--json]
 *   jig skill followup followup authority [--pr <n>] [--json]
 *   jig skill followup followup release [--pr <n>]
 *   jig skill followup followup deploy-run <run-id> [--stuck-after <minutes>]
 *
 * - `facts` reads the merge facts (JSON) and starts the run's ledger under
 *   `.context/scratch/followup/`: a merged pull request is followed up, an
 *   open one previewed, any other refused.
 * - `arms` lists the arms the run settles: the core arms minus
 *   `followup.off`, with the repository's own (`followup.arms`) before the
 *   next step, and the ones it skips with why.
 * - `item` plans where each merged item ends (`lib/item-status.ts`): the
 *   state the tracker arm moves it to, and whether the out-of-tree arm files
 *   the owed steps as items of their own or the item stays open as their
 *   home. It takes `get_issue.ts`'s JSON for every item the merge closes.
 * - `references` prints the items the merge names without closing them
 *   (JSON): each one it contributes to, with the comment naming the merge
 *   or the reason an archived Linear issue gets no comment, and each
 *   whose link is ambiguous, left for a person. None is moved.
 * - `record` writes one arm's verdict with its evidence; empty evidence is
 *   refused.
 * - `check` runs a repository arm's check command, as the integration
 *   branch's configuration names it, and records its verdict; a check that
 *   does not answer is recorded `unread`.
 * - `instructions` prints a repository arm's instructions file as the
 *   integration branch holds it.
 * - `guard` checks the run still holds the follow-up's marker before an act
 *   outside the pull request; a preview is refused before anything is asked.
 * - `settle` prints one report row per arm and how the run ends, and
 *   refuses while an arm has no verdict.
 * - `authority` prints what the follow-up may do, as the repository's
 *   `followup.authority` tightens the fixed table.
 * - `release` prints what the release arm reads (JSON): the merge's change
 *   notes, whether each still waits on the integration branch, and the
 *   changelog skill's `status.ts` report from a throwaway checkout of it.
 * - `deploy-run` prints whether a workflow run an arm waits for will settle
 *   by itself (JSON): `finished`, `moving`, or `stuck` behind a held
 *   concurrency group (`lib/deploy.ts`).
 *
 * Exit codes: 0 done; 1 `facts`: the forge or the clone could not be read,
 * `settle`: an arm has no verdict, `instructions`: the integration branch's
 * file could not be read; 2 usage, a refused verdict or an invalid
 * configuration; 3 `facts`: the pull request is neither merged nor open, or
 * its base is not the integration branch; 4 `guard` in a preview; 5 `facts`:
 * the forge refused for its rate limit (`RATE-LIMITED until <time>`).
 * `guard` otherwise exits as `marker.ts check` does: 1 the forge could not
 * be read, 2 the marker is missing or not trusted, 3 an earlier marker holds
 * the follow-up. `deploy-run` exits 1 when the forge could not
 * be read and 5 when it refused for its rate limit. `references` preserves
 * tracker failure exits, including 10 for a missing Linear reference.
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { fail, failFrom, isDigits } from "../../../../../plugin/shared/cli.ts";
import {
  consumerRoot,
  layeredConfig,
  remoteName,
} from "../../../../../plugin/shared/consumer.ts";
import { valueAt } from "../../../../../plugin/shared/config-layers.ts";
import { swallow } from "../../../../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { currentMs, isoFromMs } from "../../../../../plugin/shared/time.ts";
import {
  ghResponseStatus,
  ghRunFailure,
  type GhRun,
} from "../../../../../plugin/shared/outbound/github.ts";
import { failedBy } from "../../../../../plugin/shared/outbound/failure.ts";
import {
  ghCall,
  git,
  gitIdentityEnv,
  run,
  type RunOptions,
  type RunResult,
} from "../../../../../plugin/shared/proc.ts";
import {
  runRepoCommand,
  withPolicyTree,
} from "../../../../../plugin/shared/repo-command.ts";
import {
  type ArmPlan,
  inOrca,
  planArms,
  repoArmOf,
} from "../../shared/followup/arms.ts";
import {
  type CheckAnswer,
  checkInstructionFiles,
  describeArm,
  recordCheck,
  runCheck,
  withRepoArms,
} from "./lib/repo-arms.ts";
import type { RepoArm } from "../../shared/followup/repo-arm-parse.ts";
import {
  authorityTable,
  LEVEL_WORDS,
  renderAuthority,
} from "../../shared/followup/authority.ts";
import {
  areasFromPlan,
  type ChangeAreas,
  type Facts,
  type FactsFailure,
  gatherFacts,
  integrationBranchOf,
  remoteDefaultBranch,
  settlingBranch,
  PR_VIEW_FIELDS,
  prViewOf,
  type PrView,
} from "./lib/facts.ts";
import { guard } from "./lib/guard.ts";
import {
  readRun,
  recordVerdict,
  type RunFile,
  startRun,
  writeRun,
} from "./lib/run.ts";
import {
  type FollowupSettings,
  parseFollowupSettings,
  runConfig,
  type ShowFile,
} from "../../shared/followup/settings.ts";
import { mergeNotes, statusInCheckout } from "./lib/release.ts";
import { type ForgeRead, readDeployRun, STUCK_AFTER_MS } from "./lib/deploy.ts";
import { renderSettled, settle } from "./lib/settle.ts";
import {
  type ArchiveReferenceError,
  type ArchiveReferenceCheck,
  issueOf,
  referencedItems,
  withItemPlans,
} from "./lib/item-status.ts";
import {
  clearArchiveReferenceEvidence,
  readArchiveReferences,
} from "./lib/archive-reference-read.ts";
import { parsePostMerge } from "../../shared/pickup/post-merge.ts";
import { runSibling } from "../self.ts";
import {
  pullPolicyBranch,
  repoTarget,
} from "../../shared/drive/default-branch.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import { failureExit } from "../../shared/pickup/failure-exit.ts";
import { trackerConfigFrom } from "../../../../../plugin/shared/tracker/config.ts";

import {
  shellArgv,
  validationPlanCommand,
} from "../../../../../plugin/shared/drive/overlay.ts";

const USAGE = [
  "usage: jig skill followup followup facts <PR>",
  "       jig skill followup followup arms [--pr <n>] [--json]",
  "       jig skill followup followup item <issue.json>... [--pr <n>]",
  "       jig skill followup followup references [--pr <n>]",
  "       jig skill followup followup record <arm> <owed|not-owed|pending|unread> --evidence <text> [--item <ref>]... [--pr <n>]",
  "       jig skill followup followup check <arm> [--pr <n>]",
  "       jig skill followup followup instructions <arm> [--pr <n>]",
  "       jig skill followup followup guard <PR> --comment <marker> [--repo owner/name]",
  "       jig skill followup followup settle [--pr <n>] [--json]",
  "       jig skill followup followup authority [--pr <n>] [--json]",
  "       jig skill followup followup release [--pr <n>]",
  "       jig skill followup followup deploy-run <run-id> [--stuck-after <minutes>]",
].join("\n");

/** How long a local git call may take. */
const GIT_TIMEOUT_SEC = 60;
const FETCH_TIMEOUT_SEC = 300;
const REFERENCE_STATUS_TIMEOUT_MS = 60_000;
const AREAS_TIMEOUT_SEC = 120;
/** How long `status.ts` may take: it asks the forge about the release run and the tags. */
const STATUS_TIMEOUT_SEC = 300;

/** Stop the command with `code`, its reason on standard error. */
function stop(code: number, message: string): never {
  return fail(code, `followup: ${message}`);
}

function usage(message: string): never {
  return fail(2, `followup: ${message}`, USAGE);
}

/** An outcome's value, or the command stopped with `code` and its reason. */
function must<T>(outcome: Outcome<T>, code: number): T {
  if (!outcome.ok) stop(code, outcome.failure.reason);
  return outcome.value;
}

const root = (): string => consumerRoot();

function gitIn(dir: string, timeoutSec = GIT_TIMEOUT_SEC) {
  return (args: string[]) =>
    git(args, { cwd: dir, timeoutSec, env: gitIdentityEnv() });
}

/** A file as a revision holds it, through git. */
function showFile(dir: string): ShowFile {
  const g = gitIn(dir);
  return async (ref, path) => {
    const commit = await g(["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    if (commit.code !== 0) return undefined;
    const exists = await g(["cat-file", "-e", `${ref}:${path}`]);
    if (exists.code !== 0) return null;
    const shown = await g(["show", `${ref}:${path}`]);
    return shown.code === 0 ? shown.stdout : undefined;
  };
}

/** The pull request, through `gh`; a rate limit names when it clears. */
async function viewPr(
  pr: number,
): Promise<Outcome<PrView, "unreadable" | "rate-limited">> {
  const r = await ghCall(["pr", "view", String(pr), "--json", PR_VIEW_FIELDS]);
  return prViewOf(pr, ghRunFailure(r), r.stdout);
}

/** Runs the command that resolves changed files to change areas, and says what to call it. */
async function resolvedAreas(
  options: RunOptions,
): Promise<{ r: RunResult; by: string }> {
  const command = validationPlanCommand();
  if (command !== undefined)
    return {
      r: await run(shellArgv(command), options),
      by: "drive.validation_plan_command",
    };
  return {
    r: await runSibling(
      "change-areas",
      "resolve",
      ["--files", "-", "--format", "json", "--no-validation"],
      options,
    ),
    by: "the change-areas resolver",
  };
}

/**
 * The change areas `files` touch: from the repository's validation plan
 * command (`drive.validation_plan_command`) where it names one, as a drive
 * reads them, else from the change-areas skill's resolver.
 */
async function changeAreasOf(
  dir: string,
  files: string[],
): Promise<ChangeAreas> {
  const { r, by } = await resolvedAreas({
    cwd: dir,
    stdin: `${files.join("\n")}\n`,
    timeoutSec: AREAS_TIMEOUT_SEC,
  });
  if (r.code === 0) return areasFromPlan(r.stdout, by);
  const said = (r.stderrTail || r.stderr).trim().split("\n")[0] ?? "";
  return { known: false, reason: `${by} exited ${r.code}: ${said}` };
}

/** The follow-up's settings as a run reads them: from the integration branch where the clone has it. */
interface RunSettings {
  settings: FollowupSettings;
  /** Configuration read from the integration branch, never the preview tree. */
  values: Record<string, unknown>;
  origin: Facts["configOrigin"];
  /** The integration branch's ref the settings were read from, where `origin` says so. */
  ref: string;
  /** Whether the repository sets `changelog.file`. */
  changelog: boolean;
}

/**
 * Bring `<remote>/<branch>` up to the remote's tip before its settings are
 * read, or stop: a stale or missing copy would settle under settings the
 * branch no longer holds.
 */
async function refreshSettlingBase(
  dir: string,
  remote: string,
  branch: string,
): Promise<void> {
  const fetched = await gitIn(
    dir,
    FETCH_TIMEOUT_SEC,
  )([
    "fetch",
    "--quiet",
    remote,
    `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
  ]);
  if (fetched.code !== 0)
    stop(
      1,
      `${remote}/${branch} could not be fetched, so its follow-up settings cannot be read: ${fetched.stderr.trim()}`,
    );
}

async function settingsFor(
  dir: string,
  remote: string,
  integration: string,
): Promise<RunSettings> {
  const ref = `${remote}/${integration}`;
  const show = showFile(dir);
  const config = must(await runConfig(dir, ref, show), 2);
  const settings = must(parseFollowupSettings(config.values), 2);
  if (config.origin === "integration branch")
    must(
      await checkInstructionFiles(config.values, settings.arms, ref, show),
      2,
    );
  const file = valueAt(config.values, "changelog.file");
  return {
    settings,
    values: config.values,
    origin: config.origin,
    ref,
    changelog: typeof file === "string" && file !== "",
  };
}

/** The arms a run over `facts` settles under `read`: the core arms, with the repository's own before the next step. */
function planOf(read: RunSettings, facts: Facts): ArmPlan {
  const core = planArms({
    mode: facts.mode,
    changelog: read.changelog,
    orca: inOrca(process.env),
    off: read.settings.off,
  });
  return withRepoArms(core, read.settings.arms, facts.mode, facts.changeAreas);
}

/** `args` when there are exactly `n` of them; the command stops with `message` otherwise. */
function exactly(args: string[], n: number, message: string): string[] {
  return args.length === n ? args : usage(message);
}

/** A positive whole number, or the command stopped with `message`. */
function numberArg(text: string | undefined, message: string): number {
  return prNumber(text) ?? usage(message);
}

function prNumber(text: string | undefined): number | null {
  return text !== undefined && isDigits(text) && Number(text) > 0
    ? Number(text)
    : null;
}

/** The run `--pr` names, else the newest; the command stops when there is none. */
function loadRun(prFlag: string | undefined): { dir: string; run: RunFile } {
  const pr = prFlag === undefined ? null : prNumber(prFlag);
  if (prFlag !== undefined && pr === null) usage("give --pr a number");
  const dir = root();
  return { dir, run: must(readRun(dir, pr), 2) };
}

/** The exit of each way `facts` fails. */
const FACTS_EXIT: Record<FactsFailure, number> = {
  unreadable: 1,
  refused: 3,
  "rate-limited": 5,
};

async function factsCommand(args: string[]): Promise<number> {
  const facts = "facts takes one PR number";
  const pr = numberArg(exactly(args, 1, facts)[0], facts);
  const dir = root();
  const remote = must(
    attempt("config-invalid", "repository.remote", () => remoteName(dir)),
    2,
  );
  const local = gitIn(dir);
  // GitHub's base ref is not controlled by the preview branch.  Reading this
  // from the working configuration would let a preview choose the snapshot
  // that decides its authority.
  const viewed = await viewPr(pr);
  if (!viewed.ok) stop(FACTS_EXIT[viewed.failure.code], viewed.failure.reason);
  if (viewed.value.baseRefName === "")
    stop(1, `PR #${pr} names no base branch`);
  // The integration branch is established apart from the pull request: the
  // remote's default branch names it, and that branch's configuration may name
  // another.  The pull request's base replaces it only where the forge takes
  // changes into that base by pull request only; otherwise the base is checked
  // against the integration branch's policy.
  const defaulted =
    (await integrationBranchOf({}, remote, local)) ??
    (await remoteDefaultBranch(remote, local));
  if (defaulted === null)
    stop(
      1,
      `the remote's default branch is unknown, so the integration branch cannot be established; run git remote set-head ${remote} --auto`,
    );
  const bootstrap = await settingsFor(dir, remote, defaulted);
  const chosen =
    (await integrationBranchOf(bootstrap.values, remote, local)) ?? defaulted;
  // A merge into a base the forge takes changes into by pull request only
  // is settled there, under that base's own settings.
  const settling = await settlingBranch(
    viewed.value.baseRefName,
    chosen,
    async () => {
      const repo = await repoTarget(dir);
      return repo.ok ? pullPolicyBranch(repo.value, pr) : repo;
    },
  );
  if (!settling.ok) stop(1, settling.failure.reason);
  const integration = settling.value;
  if (integration !== chosen)
    await refreshSettlingBase(dir, remote, integration);
  const read =
    integration === defaulted
      ? bootstrap
      : await settingsFor(dir, remote, integration);
  // A base taken from the pull request is settled under its own file alone:
  // with none readable there, the working tree is no stand-in.
  if (integration !== chosen && read.origin !== "integration branch")
    stop(
      1,
      `the configuration at ${read.ref} cannot be read, so PR #${pr}'s follow-up does not use working-tree settings`,
    );
  const gathered = await gatherFacts(pr, integration, {
    view: viewPr,
    git: local,
    fetch: gitIn(dir, FETCH_TIMEOUT_SEC),
    areas: (files) => changeAreasOf(dir, files),
    values: read.values,
    remote,
    configOrigin: read.origin,
  });
  if (!gathered.ok)
    stop(FACTS_EXIT[gathered.failure.code], gathered.failure.reason);
  startRun(dir, gathered.value, planOf(read, gathered.value));
  console.log(formatJson(gathered.value));
  return 0;
}

/** The plan as lines for a person. */
function armLines(run: RunFile): string[] {
  return [
    `Arms of the follow-up of PR #${run.pr} (${run.facts.mode}):`,
    ...run.arms.apply.map((id) => {
      const repo = repoArmOf(run.arms, id);
      return repo === undefined ? `- ${id}` : `- ${id}: ${describeArm(repo)}`;
    }),
    ...run.arms.skipped.map((s) => `- ${s.id}: skipped, ${s.reason}`),
  ];
}

/**
 * The run's verdicts that still stand under the replanned `arms`: a
 * repository arm whose declaration changed (its check command, instructions
 * or skill) has to be settled again, and a verdict of an arm the plan no
 * longer applies is dropped.
 */
function keepCurrentVerdicts(run: RunFile, arms: ArmPlan): RunFile["verdicts"] {
  return Object.fromEntries(
    Object.entries(run.verdicts).filter(
      ([id]) =>
        arms.apply.includes(id) &&
        JSON.stringify(repoArmOf(run.arms, id) ?? null) ===
          JSON.stringify(repoArmOf(arms, id) ?? null),
    ),
  );
}

/**
 * The run replanned under the configuration as it stands now, saved: a
 * verdict whose arm declaration changed since it was recorded is dropped, so
 * no command acts on a stale snapshot of the declaration.
 */
async function refreshedRun(dir: string, loaded: RunFile): Promise<RunFile> {
  const { facts } = loaded;
  const read = await settingsFor(dir, facts.remote, facts.integrationBranch);
  // A plan made from the integration branch is replaced only by one read from
  // it: the fallback working-tree settings could omit an arm, and with it the
  // obligation and its verdict. The saved facts take the origin of the plan
  // installed, so a plan that once came from the branch stays protected.
  if (
    loaded.facts.configOrigin === "integration branch" &&
    read.origin !== "integration branch"
  )
    stop(
      1,
      `the configuration at ${read.ref} cannot be read, so the saved plan stays as it is: its arms are still owed`,
    );
  const arms = planOf(read, facts);
  const updated = {
    ...loaded,
    facts: { ...facts, configOrigin: read.origin },
    arms,
    verdicts: keepCurrentVerdicts(loaded, arms),
  };
  writeRun(dir, updated);
  return updated;
}

async function armsCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { pr: { type: "string" }, json: { type: "boolean" } },
    strict: true,
  });
  const { dir, run: first } = loadRun(values.pr);
  const updated = await refreshedRun(dir, first);
  console.log(
    values.json ? formatJson(updated.arms) : armLines(updated).join("\n"),
  );
  return 0;
}

async function recordCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      evidence: { type: "string" },
      item: { type: "string", multiple: true, default: [] },
      pr: { type: "string" },
    },
    allowPositionals: true,
    strict: true,
  });
  const [arm = "", verdict = ""] = exactly(
    positionals,
    2,
    "record takes an arm and a verdict",
  );
  const evidence =
    values.evidence ??
    usage("record needs --evidence <the checkable fact that settled it>");
  const { dir, run: first } = loadRun(values.pr);
  const loaded = await refreshedRun(dir, first);
  const recorded = recordVerdict(loaded, arm, verdict, evidence, values.item);
  writeRun(dir, must(recorded, 2));
  console.log(`recorded ${arm}: ${verdict}`);
  return 0;
}

async function itemCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { pr: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length === 0)
    usage(
      "item takes the get_issue.ts JSON file of every item the merge closes",
    );
  const issues = positionals.map((path) => {
    const read = attempt("unreadable", `${path} is not readable JSON`, () =>
      JSON.parse(readFileSync(path, "utf8")),
    );
    return must(issueOf(must(read, 2), path), 2);
  });
  // The working tree's layers, as tracker.ts reads them for the transition
  // this plan feeds; a repository with no configuration file has the defaults.
  const config = must(
    attempt("config-invalid", "the tracker configuration", () => {
      const overlay = layeredConfig().values;
      return {
        manualOps: trackerConfigFrom(overlay).labels.manualOps,
        policy: parsePostMerge(overlay),
      };
    }),
    2,
  );
  const { dir, run: loaded } = loadRun(values.pr);
  const planned = must(
    withItemPlans(loaded, issues, config.manualOps, config.policy),
    2,
  );
  writeRun(dir, planned.run);
  console.log(formatJson(planned.plans));
  return 0;
}

function saveArchiveReferenceRead(
  dir: string,
  run: RunFile,
  read: ArchiveReferenceCheck,
): void {
  const current = must(readRun(dir, run.pr), 2);
  if (
    current.startedAt !== run.startedAt ||
    current.facts.mergeSha !== run.facts.mergeSha
  )
    stop(
      1,
      "the follow-up restarted during the tracker read. Run references again.",
    );
  run.archivedReferences = read.archived;
  run.archiveReferenceFailures = read.failures;
  writeRun(dir, {
    ...current,
    archivedReferences: read.archived,
    archiveReferenceFailures: read.failures,
  });
}

async function refreshArchiveReferences(
  dir: string,
  run: RunFile,
): Promise<ArchiveReferenceError | null> {
  clearArchiveReferenceEvidence(dir, run);
  const settings = await settingsFor(
    dir,
    run.facts.remote,
    run.facts.integrationBranch,
  );
  if (
    run.facts.configOrigin === "integration branch" &&
    settings.origin !== "integration branch"
  )
    stop(
      1,
      `the configuration at ${settings.ref} cannot be read, so the archive-reference check does not use working-tree settings`,
    );
  const config = trackerConfigFrom(settings.values);
  if (config.adapter !== "linear") return null;
  const tracker = openTracker(config);
  const archiveStatus = tracker.archiveStatus;
  if (archiveStatus === undefined)
    stop(
      2,
      "the Linear tracker does not provide the bounded archive-status read",
    );
  const { read, failure } = await readArchiveReferences(
    run,
    archiveStatus,
    tracker,
    REFERENCE_STATUS_TIMEOUT_MS,
  );
  saveArchiveReferenceRead(dir, run, read);
  return failure;
}

async function referencesCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { pr: { type: "string" } },
    strict: true,
  });
  const { dir, run } = loadRun(values.pr);
  const needsArchiveRead =
    run.facts.mode === "post-merge" &&
    run.facts.links?.some((l) => l.kind === "contributes");
  const readFailure = needsArchiveRead
    ? await refreshArchiveReferences(dir, run)
    : null;
  if (readFailure !== null) {
    const { code, line } = failureExit(readFailure);
    console.log(
      formatJson(
        referencedItems(
          run.facts,
          run.archivedReferences,
          run.archiveReferenceFailures,
        ),
      ),
    );
    failFrom(readFailure, code, `followup: ${line}`);
  }
  console.log(
    formatJson(
      referencedItems(
        run.facts,
        run.archivedReferences,
        run.archiveReferenceFailures,
      ),
    ),
  );
  return 0;
}

/**
 * Repository arm `id` of the run, as the configuration declares it now (from
 * the integration branch where the clone has it), with the settings it was
 * read with; the command stops when the run does not settle it.
 */
async function declaredArm(
  dir: string,
  loaded: RunFile,
  id: string,
): Promise<{ arm: RepoArm; read: RunSettings }> {
  const skipped = loaded.arms.skipped.find((s) => s.id === id);
  if (skipped !== undefined)
    usage(`${id} is not an arm of this run: ${skipped.reason}`);
  if (!loaded.arms.apply.includes(id))
    usage(
      `${JSON.stringify(id)} is not an arm of this run (${loaded.arms.apply.join(", ")}); run arms again after a change to followup.arms`,
    );
  const { remote, integrationBranch } = loaded.facts;
  const read = await settingsFor(dir, remote, integrationBranch);
  const arm =
    read.settings.arms.find((a) => a.id === id) ??
    usage(`${id} is no repository arm (followup.arms) of the configuration`);
  return { arm, read };
}

/** The positional arm of `check` or `instructions`, and `--pr`. */
function armArgs(args: string[], name: string) {
  const { values, positionals } = parseArgs({
    args,
    options: { pr: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const [id = ""] = exactly(positionals, 1, `${name} takes one arm`);
  return { id, pr: values.pr };
}

/**
 * What running `arm`'s check command answers. The command and the program it
 * runs both come from the integration branch's files, copied to a directory
 * of their own: a pull request's edit of the script never executes. It runs
 * only where `followup.authority.read-only-checks` leaves it to the
 * follow-up.
 */
async function checkAnswer(
  dir: string,
  loaded: RunFile,
  arm: RepoArm,
  command: string,
  read: RunSettings,
): Promise<CheckAnswer> {
  const refusal = checkRefusal(arm, read);
  if (refusal !== null)
    return { verdict: "unread", evidence: refusal, items: [] };
  const commit = await gitIn(dir)([
    "rev-parse",
    "--verify",
    "-q",
    `${read.ref}^{commit}`,
  ]);
  const id = commit.stdout.trim();
  const ran =
    commit.code === 0 && id !== ""
      ? await withPolicyTree(dir, id, (tree) =>
          runCheck(
            { ...arm, checkCommand: command },
            loaded.facts,
            tree,
            runRepoCommand,
          ),
        )
      : failed("unreadable", `${read.ref} could not be resolved to a commit`);
  return ran.ok
    ? ran.value
    : {
        verdict: "unread",
        evidence: `${arm.id}'s check command was not run: ${ran.failure.reason}`,
        items: [],
      };
}

/** Why `arm`'s check command may not run under `read`; `null` when it may. */
function checkRefusal(arm: RepoArm, read: RunSettings): string | null {
  if (read.origin !== "integration branch")
    return `${read.ref} could not be read, so no check command was run: the working tree's configuration is not the reviewed one`;
  const level = read.settings.authority["read-only-checks"] ?? "own";
  return level === "own"
    ? null
    : `followup.authority.read-only-checks is ${level} (${LEVEL_WORDS[level]}), so the check command of ${arm.id} was not run: a person runs it, or moves the act back to own`;
}

async function checkCommand(args: string[]): Promise<number> {
  const { id, pr } = armArgs(args, "check");
  const { dir, run: first } = loadRun(pr);
  const loaded = await refreshedRun(dir, first);
  const { arm, read } = await declaredArm(dir, loaded, id);
  const command =
    arm.checkCommand ?? usage(`${id} has no check_command to run`);
  const answer = await checkAnswer(dir, loaded, arm, command, read);
  const recorded = must(recordCheck(loaded, id, answer), 2);
  writeRun(dir, recorded);
  console.log(formatJson({ arm: id, ...recorded.verdicts[id] }));
  return 0;
}

async function instructionsCommand(args: string[]): Promise<number> {
  const { id, pr } = armArgs(args, "instructions");
  const { dir, run: loaded } = loadRun(pr);
  const { arm, read } = await declaredArm(dir, loaded, id);
  const path = arm.instructions ?? usage(`${id} has no instructions file`);
  const unreadable = `${id}'s instructions (${path}) are read from ${read.ref} alone`;
  if (read.origin !== "integration branch")
    stop(1, `${unreadable}, which could not be read: record ${id} unread`);
  const text = await showFile(dir)(read.ref, path);
  if (typeof text !== "string")
    stop(1, `${unreadable}, where it could not be read: record ${id} unread`);
  process.stdout.write(text);
  return 0;
}

async function guardCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { comment: { type: "string" }, repo: { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const message = "guard takes a PR number and --comment <marker id>";
  const pr = numberArg(exactly(positionals, 1, message)[0], message);
  const marker = numberArg(values.comment, message);
  const { dir, run: loaded } = loadRun(String(pr));
  const answer = await guard(pr, marker, {
    mode: loaded.facts.mode,
    repo: values.repo,
  });
  if (answer.exit !== 0) stop(answer.exit, answer.message);
  writeRun(dir, { ...loaded, marker });
  console.log(answer.message);
  return 0;
}

async function settleCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { pr: { type: "string" }, json: { type: "boolean" } },
    strict: true,
  });
  const { dir, run: first } = loadRun(values.pr);
  const settled = must(settle(await refreshedRun(dir, first)), 1);
  console.log(values.json ? formatJson(settled) : renderSettled(settled));
  return 0;
}

async function authorityCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { json: { type: "boolean" }, pr: { type: "string" } },
    strict: true,
  });
  const { dir, run: loaded } = loadRun(values.pr);
  const read = await settingsFor(
    dir,
    loaded.facts.remote,
    loaded.facts.integrationBranch,
  );
  const table = authorityTable(read.settings.authority);
  console.log(values.json ? formatJson(table) : renderAuthority(table));
  return 0;
}

/** `changelog.notes_dir`, else the changelog skill's default. */
function notesDirOf(values: Record<string, unknown>): string {
  const configured = valueAt(values, "changelog.notes_dir");
  return typeof configured === "string" && configured !== ""
    ? configured
    : "changes";
}

async function releaseCommand(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { pr: { type: "string" } },
    strict: true,
  });
  const { dir, run: loaded } = loadRun(values.pr);
  const { facts } = loaded;
  const notesDir = notesDirOf(
    (await settingsFor(dir, facts.remote, facts.integrationBranch)).values,
  );
  const integrationRef = `${facts.remote}/${facts.integrationBranch}`;
  const fetched = await gitIn(
    dir,
    FETCH_TIMEOUT_SEC,
  )([
    "fetch",
    "--no-tags",
    facts.remote,
    `+refs/heads/${facts.integrationBranch}:refs/remotes/${integrationRef}`,
  ]);
  const local = gitIn(dir);
  const notes =
    fetched.code !== 0
      ? {
          notes: [],
          error: `the fetch of ${integrationRef} exited ${fetched.code}, so its state is stale`,
        }
      : facts.range === null
        ? { notes: [], error: "the facts hold no diff range" }
        : await mergeNotes(local, facts.range, notesDir, integrationRef);
  const status = await statusInCheckout(local, integrationRef, (checkout) =>
    runSibling("changelog", "status", ["--root", checkout, "--json"], {
      cwd: dir,
      timeoutSec: STATUS_TIMEOUT_SEC,
    }),
  );
  const report = { notesDir, notes: notes.notes, notesRead: notes.error };
  console.log(formatJson({ ...report, status }));
  return 0;
}

/** Whether GitHub says a run is not in this workflow-level concurrency group. */
export function isAbsentWorkflowGroup(
  path: string,
  response: GhRun & { stdout?: string },
): boolean {
  return (
    /\/actions\/concurrency_groups\/[^/?]+\?[^#]*\bahead_of_run=/.test(path) &&
    (ghRunFailure(response)?.code === "not-found" ||
      responseStatus(response) === 422)
  );
}

/**
 * The status of a failed call: the one the client captured, else the
 * `status` the forge's own JSON error body carries, which stays readable
 * when budget governance is off and no headers are captured.
 */
function responseStatus(response: GhRun & { stdout?: unknown }): number | null {
  const captured = ghResponseStatus(response);
  if (captured !== null) return captured;
  // A held, unstarted, timed-out or overflowed run produced no complete
  // answer, so whatever its stdout holds is not the forge's status.
  if (
    response.held !== undefined ||
    response.spawnFailed === true ||
    response.timedOut ||
    response.bufferExceeded === true
  )
    return null;
  if (typeof response.stdout !== "string") return null;
  try {
    const body: unknown = JSON.parse(response.stdout);
    if (typeof body !== "object" || body === null) return null;
    const status = Number((body as { status?: unknown }).status);
    return Number.isInteger(status) ? status : null;
  } catch (err) {
    swallow(err, "the forge's error body is not JSON");
    return null;
  }
}

/** `gh api <path>` in the repository, parsed. */
function forgeRead(dir: string): ForgeRead {
  return async (path) => {
    const r = await ghCall(["api", path], { cwd: dir });
    const failure = ghRunFailure(r);
    if (failure?.code === "rate-limited")
      return failedBy(
        "rate-limited",
        failure,
        `RATE-LIMITED until ${isoFromMs(failure.until ?? 0)}: ${failure.reason}`,
      );
    // `ahead_of_run` returns 422 when this run has only job-level membership
    // in a listed group. That is equivalent to an inactive group's 404: this
    // group cannot hold the workflow run, so another listed group may still.
    if (failure !== null && isAbsentWorkflowGroup(path, r))
      return failed("not-in-group", `gh api ${path}: ${failure.reason}`);
    if (failure !== null)
      return failedBy(
        "unreadable",
        failure,
        `gh api ${path}: ${failure.reason}`,
      );
    return attempt(
      "unreadable",
      `gh api ${path} answered in a form that does not read`,
      (): unknown => JSON.parse(r.stdout),
    );
  };
}

async function deployRunCommand(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { "stuck-after": { type: "string" } },
    allowPositionals: true,
    strict: true,
  });
  const takes = "deploy-run takes one run id";
  const id = numberArg(exactly(positionals, 1, takes)[0], takes);
  if (!Number.isSafeInteger(id)) usage(`${takes} that fits a safe integer`);
  const after = values["stuck-after"];
  if (after !== undefined && prNumber(after) === null)
    usage("give --stuck-after a whole number of minutes");
  const stuckAfterMs =
    after === undefined ? STUCK_AFTER_MS : Number(after) * 60_000;
  if (!Number.isSafeInteger(stuckAfterMs))
    usage("the minutes given to --stuck-after are too many");
  const read = await readDeployRun(
    id,
    forgeRead(root()),
    currentMs(),
    stuckAfterMs,
  );
  if (!read.ok)
    stop(read.failure.code === "rate-limited" ? 5 : 1, read.failure.reason);
  console.log(formatJson(read.value));
  return 0;
}

const COMMANDS: Record<string, (args: string[]) => Promise<number>> = {
  facts: factsCommand,
  arms: armsCommand,
  item: itemCommand,
  references: referencesCommand,
  record: recordCommand,
  check: checkCommand,
  instructions: instructionsCommand,
  guard: guardCommand,
  settle: settleCommand,
  authority: authorityCommand,
  release: releaseCommand,
  "deploy-run": deployRunCommand,
};

/** Whether `error` is `node:util`'s refusal of an unknown or malformed option. */
function refusedOption(error: unknown): error is TypeError {
  return error instanceof TypeError && "code" in error;
}

async function help(_args: string[]): Promise<number> {
  console.log(USAGE);
  return 0;
}

export async function main(argv: string[]): Promise<number> {
  const [name = "", ...rest] = argv;
  const handler =
    { ...COMMANDS, "--help": help, "-h": help }[name] ??
    usage(`unknown command ${JSON.stringify(name)}`);
  return handler(rest).catch(usageOrRethrow);
}

/** `node:util`'s refusal of an option as a usage error; anything else rethrown. */
function usageOrRethrow(error: unknown): never {
  if (refusedOption(error)) usage(error.message);
  throw error;
}
