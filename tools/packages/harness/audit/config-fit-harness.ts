import { rmSync } from "node:fs";
import { isRecord } from "../../../../lib/record.ts";
import { Defect } from "../../../../plugin/shared/outcome.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const repos: string[] = [];

/** Remove every scratch repository a test file made; call it from `afterAll`. */
export function cleanupRepos(): void {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
}

/** A scratch repository holding `files`, removed when the test file ends. */
export const repo = (files: Record<string, string>) => {
  const r = scratchRepo(files);
  repos.push(r);
  return r;
};

export interface Report {
  file: string;
  configured: boolean;
  forge: string;
  facts: Record<string, string>;
  findings: { id: string; severity: string; message: string }[];
  declined: { finding: { id: string } }[];
  suggestions: {
    field: string;
    key?: string;
    value: unknown;
    evidence: string;
  }[];
  draft?: string;
}

function isReport(value: unknown): value is Report {
  return (
    isRecord(value) &&
    typeof value.file === "string" &&
    typeof value.configured === "boolean" &&
    typeof value.forge === "string" &&
    isRecord(value.facts) &&
    Array.isArray(value.findings) &&
    Array.isArray(value.declined) &&
    Array.isArray(value.suggestions)
  );
}

function parseReport(text: string): Report {
  const value: unknown = JSON.parse(text);
  if (!isReport(value))
    throw new Defect("config-fit --json did not print a report object");
  return value;
}

export function fit(
  files: Record<string, string>,
  args: string[] = ["--offline"],
  env?: Record<string, string>,
): { code: number; report: Report; dir: string } {
  const dir = repo(files);
  const run = runScript("config-fit.ts", [...args, "--json"], dir, env);
  if (run.code === 2) throw new Defect(run.err);
  return { code: run.code, report: parseReport(run.out), dir };
}

/** Run config-fit with `--json` in an existing repository. */
export function fitIn(dir: string, args: string[], env = cleanEnv()): Report {
  const run = runScript("config-fit.ts", [...args, "--json"], dir, env);
  if (run.code === 2) throw new Defect(run.err);
  return parseReport(run.out);
}

export const ids = (r: Report, severity?: string) =>
  r.findings
    .filter((f) => !severity || f.severity === severity)
    .map((f) => f.id);
