/** The one reader of CI workflow files for Jig's gates: it lists GitHub
 * Actions workflows and composite actions, and parses each file with js-yaml,
 * vendored beside this file. js-yaml rejects a repeated key where Bun's parser
 * keeps the last one, so a duplicated job or step cannot hide behind its
 * second copy. The PR-target safety lint (`module-gates.ts`) and M13's
 * workflow-convention lint read workflows only through this module. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { load as loadYaml } from "./vendor/js-yaml.mjs";

/** A folder's YAML files; `missing` when the folder does not exist, `error`
 * when it exists but cannot be read. */
export type Listing =
  | { files: string[] }
  | { missing: true }
  | { error: string };

const YAML_FILE = /\.ya?ml$/;
const ACTION_FILE = /^action\.ya?ml$/;

function folder(dir: string): Listing | undefined {
  try {
    if (!statSync(dir).isDirectory())
      return { error: `not a directory: ${dir}` };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { missing: true };
    return { error: `cannot inspect ${dir}: ${String(e)}` };
  }
  return undefined;
}

/** The workflow files directly under `dir` (`*.yml`, `*.yaml`), sorted. */
export function workflowFiles(dir: string): Listing {
  const problem = folder(dir);
  if (problem) return problem;
  try {
    return {
      files: readdirSync(dir)
        .filter((f) => YAML_FILE.test(f))
        .sort()
        .map((f) => join(dir, f)),
    };
  } catch (e) {
    return { error: `cannot scan ${dir}: ${String(e)}` };
  }
}

/** The composite-action definitions under `dir` at any depth
 * (`action.yml`, `action.yaml`), sorted; an installed dependency under
 * `node_modules/` is not the repository's own action. */
export function actionFiles(dir: string): Listing {
  const problem = folder(dir);
  if (problem) return problem;
  try {
    return {
      files: readdirSync(dir, { recursive: true, encoding: "utf8" })
        .filter((f) => {
          const parts = f.split(/[\\/]/);
          return (
            !parts.includes("node_modules") &&
            ACTION_FILE.test(parts.pop() ?? "")
          );
        })
        .sort()
        .map((f) => join(dir, f)),
    };
  } catch (e) {
    return { error: `cannot scan ${dir}: ${String(e)}` };
  }
}

/** A parsed YAML file: its text, for line numbers, and its document. */
export interface YamlFile {
  path: string;
  raw: string;
  doc: unknown;
}

/** Read and parse one YAML file, or say why it cannot be read as YAML. */
export function readYaml(path: string): YamlFile | { error: string } {
  let raw: string;
  try {
    if (!statSync(path).isFile()) return { error: `not a file: ${path}` };
    raw = readFileSync(path, "utf8");
  } catch (e) {
    return { error: `cannot read ${path}: ${String(e)}` };
  }
  try {
    return { path, raw, doc: loadYaml(raw) };
  } catch (e) {
    return { error: `cannot parse ${path} as YAML: ${String(e)}` };
  }
}
export interface WorkflowJob {
  id: string;
  job: unknown;
  needs: string[];
}
/** A parsed workflow's jobs with lowercased ids and `needs:` dependencies.
 * A document without a `jobs:` mapping is returned as one unnamed job. */
export function workflowJobs(doc: unknown): WorkflowJob[] {
  const jobs = (doc as { jobs?: unknown } | null)?.jobs;
  if (!jobs || typeof jobs !== "object" || Array.isArray(jobs))
    return [{ id: "", job: doc, needs: [] }];
  return Object.entries(jobs).map(([id, job]) => {
    const rawNeeds = (job as { needs?: unknown } | null)?.needs;
    const needs =
      typeof rawNeeds === "string"
        ? [rawNeeds.toLowerCase()]
        : Array.isArray(rawNeeds)
          ? rawNeeds.map((n) => String(n).toLowerCase())
          : [];
    return { id: id.toLowerCase(), job, needs };
  });
}
/** The events a parsed workflow's `on:` names, in scalar, list or map form. */
export function workflowEvents(doc: unknown): string[] {
  const on = (doc as { on?: unknown } | null)?.on;
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  return on && typeof on === "object" ? Object.keys(on) : [];
}
/** Whether any job satisfying `sink` is (itself or transitively via `needs:`)
 * reachable from a job satisfying `source`. */
export function anyJobReaches(
  jobs: WorkflowJob[],
  source: (job: WorkflowJob) => boolean,
  sink: (job: WorkflowJob) => boolean,
): boolean {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const src = new Map(jobs.map((j) => [j.id, source(j)]));
  const reaches = (id: string, seen: Set<string>): boolean => {
    if (seen.has(id)) return false;
    seen.add(id);
    if (src.get(id)) return true;
    const job = byId.get(id);
    return !!job && job.needs.some((dep) => reaches(dep, seen));
  };
  return jobs.some((job) => sink(job) && reaches(job.id, new Set()));
}
