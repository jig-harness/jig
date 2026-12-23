/**
 * The ladder config a pull request review reads: `.config/review-triage.yaml`
 * from a trusted policy branch, never from the review checkout, so a pull
 * request cannot loosen the ladder that decides its own findings.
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
import type {
  FindingGrounds,
  GroundStatus,
} from "../../../../../plugin/shared/drive/finding-grounds.ts";
import { readFileAtCommit } from "../../../../../plugin/shared/repo-command.ts";
import { pullPolicy, repoTarget } from "../drive/default-branch.ts";
import {
  LADDER_CONFIG_RELPATH,
  type LadderVerdict,
  type LoadResult,
  loadLadder,
  validateLadder,
} from "./ladder.ts";

/** Optional grounds evidence stored alongside a keyed ladder verdict. */
export interface LadderGroundsObservation {
  /** Automatic reading of the individual grounds in a severe finding's text. */
  grounds?: FindingGrounds;
  /** The pass's aggregate judgment, which may leave individual grounds unknown. */
  passGrounds?: GroundStatus;
  /** The stance with one severity step lowered under the same policy and inputs. */
  loweredStance?: LadderVerdict["stance"];
}

export interface ReviewLadderOptions {
  /**
   * The pull request under review, or `""` when confirmed to have none. With
   * one, the canonical file is read from the trusted policy branch (never
   * from the review checkout); with `""`, the working tree's canonical file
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
 * names a file, else `.config/review-triage.yaml` from the driver's snapshot
 * (`$DRIVE_PR_POLICY_BOUND` for a stacked pull request, else
 * `$DRIVE_PR_POLICY_BASE`) when present, else freshly read from the forge via
 * `pullPolicy` (the pull request's base branch when it is the default branch
 * or requires a pull request for changes, otherwise the default branch). A
 * pull request that changes `.config/review-triage.yaml` therefore cannot
 * loosen the ladder that decides its own findings: the working checkout's file
 * is read only when `pr` is `""`.
 */
export async function loadLadderForReview(
  options: ReviewLadderOptions = {},
): Promise<LoadResult> {
  const env = options.env ?? process.env;
  const override = env.JIG_REVIEW_TRIAGE_CONFIG;
  if (override !== undefined && override.trim() !== "")
    return loadLadder(override);
  const root = options.root ?? consumerRoot(process.cwd(), env);
  const pr = (options.pr ?? "").trim();
  if (pr === "") {
    const loaded = await loadLadder(join(root, LADDER_CONFIG_RELPATH));
    return { ...loaded, configLabel: LADDER_CONFIG_RELPATH };
  }
  if (!/^\d+$/.test(pr))
    return unreadableBase(`${JSON.stringify(pr)} is not a pull request number`);

  const snapshot = selectDriverSnapshot(env, pr);
  if (snapshot.kind === "missing") return unreadableBase(snapshot.reason);
  if (snapshot.kind === "commit")
    return loadBaseAt(root, pr, snapshot.commit, snapshot.source);
  return loadFromForge(root, pr);
}

type SnapshotSelection =
  | { kind: "none" }
  | { kind: "commit"; commit: string; source: "base" | "bound" }
  | { kind: "missing"; reason: string };

/** Pick the driver policy commit to read (`bound` for stacked drives, else `base`). */
function selectDriverSnapshot(
  env: Record<string, string | undefined>,
  pr: string,
): SnapshotSelection {
  const baseCommit = (env[POLICY_BASE_VARIABLE] ?? "").trim();
  const boundCommit = (env[POLICY_BOUND_VARIABLE] ?? "").trim();
  const envTarget = (env.DRIVE_PR_TARGET ?? "").trim();
  const matchesTarget = envTarget === pr;
  if (
    !matchesTarget &&
    (envTarget !== "" || (baseCommit === "" && boundCommit === ""))
  ) {
    return { kind: "none" };
  }
  if (boundCommit !== "") {
    return { kind: "commit", commit: boundCommit, source: "bound" };
  }
  if (baseCommit !== "") {
    return { kind: "commit", commit: baseCommit, source: "base" };
  }
  return {
    kind: "missing",
    reason: `the driver named no base-branch commit in $${POLICY_BASE_VARIABLE} for pull request #${pr}`,
  };
}

/** Read `.config/review-triage.yaml` from the forge via `pullPolicy`. */
async function loadFromForge(root: string, pr: string): Promise<LoadResult> {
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
  const where = `the policy branch ${policy.value.branch} at ${policy.value.commit.slice(0, 12)}`;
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
  source: "base" | "bound",
): Promise<LoadResult> {
  const read = await readFileAtCommit(root, commit, LADDER_CONFIG_RELPATH);
  const which =
    source === "bound"
      ? "the integration branch"
      : "the pull request's base branch";
  if (!read.ok)
    return unreadableBase(
      `${LADDER_CONFIG_RELPATH} at ${commit.slice(0, 12)} on ${which} could not be read for #${pr} (${read.failure.reason})`,
    );
  if (read.value === null)
    return {
      config: null,
      anomaly: `${LADDER_CONFIG_RELPATH} is not present on ${which} at ${commit.slice(0, 12)} for #${pr}`,
      configLabel: LADDER_CONFIG_RELPATH,
    };
  return parseLadderText(
    read.value,
    LADDER_CONFIG_RELPATH,
    `${LADDER_CONFIG_RELPATH} at ${commit.slice(0, 12)} on ${which} for #${pr}`,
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

export function unreadableBase(reason: string): LoadResult {
  return {
    config: null,
    anomaly: `the pull request's base branch ladder could not be read: ${reason}`,
    configLabel: LADDER_CONFIG_RELPATH,
  };
}
