/**
 * The ladder config a pull request review reads: `.config/review-triage.yaml`
 * from the pull request's base branch, never from the review checkout, so a
 * pull request cannot loosen the ladder that decides its own findings.
 *
 * Every failure fails open — `config: null` with an announced anomaly, never
 * the working checkout's file in its place — matching the ladder's polarity:
 * it only ever declines findings.
 */
import { join } from "node:path";
import { consumerRoot } from "../../../../../plugin/shared/consumer.ts";
import {
  POLICY_BASE_VARIABLE,
  POLICY_BOUND_VARIABLE,
} from "../../../../../plugin/shared/autonomy.ts";
import { readFileAtCommit } from "../../../../../plugin/shared/repo-command.ts";
import { pullPolicy, repoTarget } from "../drive/default-branch.ts";
import {
  LADDER_CONFIG_RELPATH,
  type LoadResult,
  loadLadder,
  validateLadder,
} from "./ladder.ts";

export interface ReviewLadderOptions {
  /**
   * The pull request under review, or `""` when none is known. With one,
   * the canonical file is read from the pull request's base branch, never
   * from the review checkout; with none, the working tree's canonical file
   * is read, as a person's local session does.
   */
  pr?: string;
  /** The repository root; `consumerRoot()` by default. */
  root?: string;
  /** The environment naming the driver's base snapshot; `process.env` by default. */
  env?: Record<string, string | undefined>;
}

/**
 * Load the ladder for a review of `pr`: `$JIG_REVIEW_TRIAGE_CONFIG` when it
 * names a file, else `.config/review-triage.yaml` as the pull request's base
 * branch holds it — the driver's snapshot in `$DRIVE_PR_POLICY_BASE` (or the
 * integration branch's in `$DRIVE_PR_POLICY_BOUND`) when present, else
 * freshly read from the forge. A pull request that changes `.config/review-triage.yaml`
 * therefore cannot loosen the ladder that decides its own findings: the
 * working checkout's file is read only when no pull request is known.
 */
export async function loadLadderForReview(
  options: ReviewLadderOptions = {},
): Promise<LoadResult> {
  const env = options.env ?? process.env;
  const override = env.JIG_REVIEW_TRIAGE_CONFIG;
  if (override !== undefined && override.trim() !== "")
    return loadLadder(override);
  const root = options.root ?? consumerRoot(process.cwd(), env);
  const workingTree = async (): Promise<LoadResult> => {
    const loaded = await loadLadder(join(root, LADDER_CONFIG_RELPATH));
    return { ...loaded, configLabel: LADDER_CONFIG_RELPATH };
  };
  const pr = (options.pr ?? "").trim();
  if (pr === "") return workingTree();
  if (!/^\d+$/.test(pr))
    return unreadableBase(`${JSON.stringify(pr)} is not a pull request number`);

  const baseCommit = (env[POLICY_BASE_VARIABLE] ?? "").trim();
  const boundCommit = (env[POLICY_BOUND_VARIABLE] ?? "").trim();
  const envTarget = (env.DRIVE_PR_TARGET ?? "").trim();
  if (envTarget === pr) {
    const commit = boundCommit === "" ? baseCommit : boundCommit;
    if (commit === "")
      return unreadableBase(
        `the driver named no base-branch commit in $${POLICY_BASE_VARIABLE} for pull request #${pr}`,
      );
    return loadBaseAt(root, pr, commit);
  }
  if (envTarget === "" && (baseCommit !== "" || boundCommit !== "")) {
    const commit = boundCommit === "" ? baseCommit : boundCommit;
    return loadBaseAt(root, pr, commit);
  }

  const target = await repoTarget(root);
  if (!target.ok)
    return unreadableBase(
      `the pull request's base branch could not be read (${target.failure.reason})`,
    );
  const policy = await pullPolicy(
    target.value,
    Number.parseInt(pr, 10),
    LADDER_CONFIG_RELPATH,
  );
  if (!policy.ok)
    return unreadableBase(
      `the pull request's base branch could not be read (${policy.failure.reason})`,
    );
  const where = `the pull request's base branch ${policy.value.branch} at ${policy.value.commit.slice(0, 12)}`;
  if (policy.value.config === null)
    return {
      config: null,
      anomaly: `${LADDER_CONFIG_RELPATH} is not present on ${where}`,
      configLabel: LADDER_CONFIG_RELPATH,
    };
  return parseLadderText(
    policy.value.config,
    LADDER_CONFIG_RELPATH,
    `${LADDER_CONFIG_RELPATH} on ${where}`,
  );
}

/** Load the ladder config at `commit`, failing open when unreadable. */
async function loadBaseAt(
  root: string,
  pr: string,
  commit: string,
): Promise<LoadResult> {
  const read = await readFileAtCommit(root, commit, LADDER_CONFIG_RELPATH);
  if (!read.ok)
    return unreadableBase(
      `${LADDER_CONFIG_RELPATH} at ${commit.slice(0, 12)} on the pull request's base branch could not be read for #${pr} (${read.failure.reason})`,
    );
  if (read.value === null)
    return {
      config: null,
      anomaly: `${LADDER_CONFIG_RELPATH} is not present on the pull request's base branch at ${commit.slice(0, 12)} for #${pr}`,
      configLabel: LADDER_CONFIG_RELPATH,
    };
  return parseLadderText(
    read.value,
    LADDER_CONFIG_RELPATH,
    `${LADDER_CONFIG_RELPATH} at ${commit.slice(0, 12)} on the pull request's base branch for #${pr}`,
  );
}

/** Parse and validate ladder config `text`, named in anomalies as `where`. */
async function parseLadderText(
  text: string,
  configLabel: string,
  where: string,
): Promise<LoadResult> {
  let doc: unknown;
  try {
    const { load } = await import("../../../../../plugin/shared/yaml.ts");
    doc = load(text);
  } catch (err) {
    return {
      config: null,
      anomaly: `${where} could not be parsed as YAML (${err instanceof Error ? err.message : String(err)})`,
      configLabel,
    };
  }
  try {
    return { config: validateLadder(doc), configLabel, anomaly: "" };
  } catch (err) {
    return {
      config: null,
      anomaly: `${where} is not a valid ladder config: ${err instanceof Error ? err.message : String(err)}`,
      configLabel,
    };
  }
}

function unreadableBase(reason: string): LoadResult {
  return {
    config: null,
    anomaly: `the pull request's base branch ladder could not be read: ${reason}`,
    configLabel: LADDER_CONFIG_RELPATH,
  };
}
