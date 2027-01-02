// Scope: the jobs that decide what a release's signature says, in
// `.github/workflows/release-build.yml`. `sign` will hold the signing key, so it
// may run nothing that the repository or a build can change: it checks nothing
// out, uses only GitHub's two artifact actions, and has no permission, no
// environment, no secret and no condition. `inputs` says which earlier files are
// taken over, and `compare` stands before the signature.
//
// What a script does cannot be judged by a list of forbidden words, as shell
// has too many ways to say one thing. So everything up to the signature is held
// to the digest of what was reviewed: every change, a newer action included,
// turns this red until a person has read it and its digest is written here.
// The digest stands in the same commit as the workflow, so this cannot tell who
// read it: that is for the person who approves the merge (ADR-0003), and a
// changed REVIEWED is what they look for.
// The rules beside it name what must not come in even then. Exit 1 on a finding; 2 when the workflow cannot be read.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../lib/cli.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { isRecord } from "../lib/record.ts";
import { readYaml } from "../lib/workflows.ts";

const GATE = "release-signing";
/** The workflow that this commit says was reviewed (`reviewedDigest`). */
const REVIEWED =
  "eb31ed537e38e7407577103d69ef905751cf99feae26f8e4f9290f464c8e9c9c";
export const WORKFLOW = ".github/workflows/release-build.yml";

const PINNED = /^(actions\/(?:download|upload)-artifact)@[0-9a-f]{40}$/;
/** A folder of its own below the runner's temporary one, where the runner keeps its scripts. */
const FOLDER = /^\$\{\{ runner\.temp \}\}(?:\/[a-z][a-z-]*)+$/;
const ARTIFACT = /^[a-z][a-z-]*$/;
const JOB_KEYS = [
  "name",
  "needs",
  "outputs",
  "permissions",
  "runs-on",
  "steps",
  "timeout-minutes",
];
const STEP_KEYS = ["env", "id", "name", "run", "uses", "with"];
const WITH_KEYS = ["if-no-files-found", "name", "path", "retention-days"];
/** The only thing the signing script is told: the digest of the list that was compared. */
const SIGN_ENV = { LIST: "$" + "{{ needs.compare.outputs.list }}" };
type Fields = Readonly<Record<string, unknown>>;
const fieldsOf = (value: unknown): Fields => (isRecord(value) ? value : {});
const listOf = (value: unknown): readonly unknown[] =>
  [value].flat().filter((each) => each !== undefined);

/** Every text below `value`, its keys included. */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(texts);
  return isRecord(value)
    ? Object.entries(value).flatMap(([key, each]) => [key, ...texts(each)])
    : [];
}

const isEmptyMap = (value: unknown): boolean =>
  isRecord(value) && Object.keys(value).length === 0;

/** One digest for the whole workflow less `try`, which comes after the signature; layout and YAML comments do not count. */
export function reviewedDigest(doc: unknown): string {
  const workflow = fieldsOf(doc);
  const { try: _, ...jobs } = fieldsOf(workflow.jobs);
  return createHash("sha256")
    .update(JSON.stringify({ ...workflow, jobs }))
    .digest("hex");
}

/** The names in `map` that are not among `known`. */
const others = (map: Fields, known: readonly string[]): string[] =>
  Object.keys(map).filter((key) => !known.includes(key));

/** What is wrong with the artifact action of a step. */
function actionProblems(step: Fields, action: unknown): string[] {
  if (typeof action !== "string" || !PINNED.test(action))
    return [`uses ${String(action)}`];
  const moved = fieldsOf(step.with);
  const problems = others(moved, WITH_KEYS).map(
    (key) => `gives an artifact action \`${key}:\``,
  );
  if (!ARTIFACT.test(String(moved.name ?? "")))
    problems.push("does not name the one artifact it moves");
  if (!FOLDER.test(String(moved.path ?? "")))
    problems.push("moves an artifact to or from another place than its folder");
  return problems;
}

/** What is wrong with one step of a job that runs nothing from the repository; only a script may be told `scriptEnv`. */
function stepProblems(step: Fields, scriptEnv: Fields): string[] {
  const allowed = step.uses === undefined ? scriptEnv : {};
  return [
    ...others(step, STEP_KEYS).map((key) => `has a step with \`${key}:\``),
    ...(step.uses === undefined ? [] : actionProblems(step, step.uses)),
    ...(JSON.stringify(step.env ?? {}) === JSON.stringify(allowed)
      ? []
      : ["gives a step other variables than it needs"]),
  ];
}

/** What is wrong with a job that decides or makes the signature. */
function closedJobProblems(job: Fields, scriptEnv: Fields = {}): string[] {
  const problems = others(job, JOB_KEYS).map((key) => `has \`${key}:\``);
  if (!isEmptyMap(job.permissions))
    problems.push("does not say `permissions: {}`");
  if (job["runs-on"] !== "ubuntu-latest")
    problems.push("runs on another machine than GitHub's own `ubuntu-latest`");
  return [
    ...problems,
    ...listOf(job.steps).flatMap((step) =>
      stepProblems(fieldsOf(step), scriptEnv),
    ),
  ];
}

function signProblems(job: Fields): string[] {
  const problems = closedJobProblems(job, SIGN_ENV);
  if (JSON.stringify(listOf(job.needs)) !== '["compare"]')
    problems.push("does not wait for `compare`, and for it alone");
  if (job.outputs !== undefined) problems.push("has `outputs:`");
  return problems;
}

/** What is wrong with the job after the signature, which the digest leaves out: run before it, its code could reach what is signed. */
function tryProblems(job: Fields): string[] {
  const problems: string[] = [];
  if (JSON.stringify(listOf(job.needs)) !== '["sign"]')
    problems.push("does not wait for `sign`");
  if (job.uses !== undefined) problems.push("has `uses:`");
  return problems;
}

/** What is wrong with the rights of one job, whichever it is. */
function rightsProblems(id: string, job: Fields): string[] {
  const problems: string[] = [];
  const given = job.permissions ?? {};
  const isReading =
    isRecord(given) &&
    Object.values(given).every((right) => right === "read" || right === "none");
  if (!isReading) problems.push(`lets job \`${id}\` write`);
  if (job.environment !== undefined)
    problems.push(`gives job \`${id}\` an environment`);
  return problems;
}

/** What is wrong with the workflow around the two jobs. */
function workflowProblems(doc: Fields): string[] {
  const problems = [
    ...others(fieldsOf(doc.on), ["workflow_dispatch", "pull_request"]).map(
      (event) => `runs on \`${event}\``,
    ),
    ...["env", "defaults"]
      .filter((key) => doc[key] !== undefined)
      .map((key) => `has \`${key}:\`, which reaches the signing job`),
    ...Object.entries(fieldsOf(doc.jobs)).flatMap(([id, job]) =>
      rightsProblems(id, fieldsOf(job)),
    ),
  ];
  if (JSON.stringify(doc.permissions) !== '{"contents":"read"}')
    problems.push("does not say `permissions:` with `contents: read` alone");
  if (texts(doc).some((text) => /\bsecrets\b/i.test(text)))
    problems.push("names a secret");
  return problems;
}

/** Every finding in the workflow's parsed document. */
export function signingFindings(doc: unknown, raw = ""): Finding[] {
  const jobs = fieldsOf(fieldsOf(doc).jobs);
  const found = (
    job: string | undefined,
    problem: string,
    remedy?: string,
  ): Finding => {
    const at =
      job === undefined
        ? -1
        : raw.split("\n").findIndex((line) => line.startsWith(`  ${job}:`));
    return {
      rule: GATE,
      file: WORKFLOW,
      line: at < 0 ? undefined : at + 1,
      problem:
        job === undefined
          ? `the workflow ${problem}`
          : `job \`${job}\` ${problem}`,
      remedy:
        remedy ??
        "the job that holds the signing key runs nothing the repository or a build can change, and the workflow writes nothing (design/releases.md#two-keys); take it out, or have the owner approve a change of this check",
    };
  };
  const { compare, sign } = jobs;
  if (!isRecord(compare) || !isRecord(sign))
    return [found(undefined, "has no job `compare` and `sign`")];
  const digest = reviewedDigest(doc);
  return [
    ...(digest === REVIEWED
      ? []
      : [
          found(
            undefined,
            "is not the one that was reviewed",
            `have a security reader read the change, then set REVIEWED in scripts/check-release-signing.ts to ${digest}`,
          ),
        ]),
    ...workflowProblems(fieldsOf(doc)).map((each) => found(undefined, each)),
    ...closedJobProblems(compare).map((each) => found("compare", each)),
    ...(JSON.stringify(listOf(compare.needs)) === '["build"]'
      ? []
      : [found("compare", "does not wait for `build`")]),
    ...signProblems(sign).map((each) => found("sign", each)),
    ...(jobs.try === undefined ? [] : tryProblems(fieldsOf(jobs.try))).map(
      (each) => found("try", each),
    ),
  ];
}

export function checkReleaseSigning(
  root = ".",
  env: Record<string, string | undefined> = process.env,
): number {
  const path = join(root, WORKFLOW);
  if (!existsSync(path)) return couldNotCheck(GATE, `no ${WORKFLOW}`, env);
  const file = readYaml(path);
  if ("error" in file) return couldNotCheck(GATE, file.error, env);
  const findings = signingFindings(file.doc, file.raw);
  if (findings.length > 0) {
    reportFindings(findings, env);
    return 1;
  }
  console.log(
    `${GATE}: OK — the signing job has no checkout, permission, environment or secret, and the workflow is the one this commit says was reviewed`,
  );
  return 0;
}
if (import.meta.main) cli(() => checkReleaseSigning(process.argv[2]));
