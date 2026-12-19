/**
 * A whole small study for the tests of its commands: a scratch repository
 * whose history has cases for both procedures of the pilot, the pilot's study
 * and catalog copied to a private place, a throwaway host, and the command in
 * a process of its own under that host's Jig home.
 */
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withoutLeakyGitEnv } from "../../../plugin/shared/guarded-git-spawn.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { dump } from "../../../plugin/shared/yaml.ts";
import { modulesFor } from "../pilot/settings-closure.ts";
import { grantPilot, settled } from "../pilot/test-pilot.ts";
import { routedRepo } from "../pilot/test-routing.ts";
import { STAGE_SCOPE_ENV } from "../staging.ts";
import { newStageScope, removeStageScope } from "../test-confinement.ts";
import { REPOSITORY, type TestHost, testHost } from "../test-host.ts";
import { answer, type Provider } from "../test-judge.ts";
import { scratch, type ScratchRepo, scratchRepo } from "../test-repo.ts";
import type { Blocker } from "./blockers.ts";
import type { RunSummary, Verification } from "./execute.ts";
import type { ProcedureReport } from "./model.ts";
import type { SealResult } from "./seal.ts";
import type { Selection } from "./select.ts";

const ROOT = join(import.meta.dir, "../../..");
const PILOT = join(import.meta.dir, "../pilot");
const PIN = "0".repeat(40);
export const REFERENCE = "plugin/CONFIGURATION.md";
export const GRADER = "An Example Person";

/** The modules the map of settings probes. */
const PROBED = [
  "plugin/dispatch/lib/progress-review-config.ts",
  "plugin/dispatch/lib/progress-review-tick.ts",
  "plugin/dispatch/lib/steward-apply.ts",
  "plugin/dispatch/lib/steward-config.ts",
];

const ENTRIES = {
  "steward.enabled": "`false`; whether the steward runs",
  "steward.every": "none; still read as a duration, and ignored",
  "progress_review.enabled": "`false`; whether the review runs",
  "progress_review.every": "`6h`; how long until the next review is due",
};

/** The reference, with other words for some settings. */
export const documented = (
  other: Partial<Record<keyof typeof ENTRIES, string>> = {},
): string =>
  [
    "| Setting | Default and meaning |",
    "| --- | --- |",
    ...Object.entries({ ...ENTRIES, ...other }).map(
      ([name, said]) => `| \`${name}\` | ${said} |`,
    ),
    "",
  ].join("\n");

export const WRONG = { "progress_review.enabled": "`true`; whether it runs" };

/** The commits of the small history after its first, oldest first, by what each does. */
const EDITS = {
  owned: { "services/orders/main.ts": "export const orders = 2;\n" },
  clean: { "services/ledger/page.ts": "export const page = 1;\n" },
  wrong: { [REFERENCE]: documented(WRONG) },
  right: { [REFERENCE]: documented() },
  unowned: { "services/ledger/book.ts": "export const book = 2;\n" },
} as const;
type Edit = keyof typeof EDITS;

export interface StudyBed {
  repo: ScratchRepo;
  host: TestHost;
  /** The commit each edit made. */
  heads: Record<Edit, string>;
  /** The commit before the first edit. */
  base: string;
  /** Write a private study, `over` its section, and answer its file. */
  study: (over?: object) => string;
}

/** The whole history, its modules those this repository has now. */
async function history(): Promise<Pick<StudyBed, "repo" | "heads" | "base">> {
  const repo = routedRepo();
  const checkout = {
    readFile: async (_revision: "base" | "head", path: string) =>
      ok({ bytes: readFileSync(join(ROOT, path)), truncated: false }),
  };
  const modules = settled(await modulesFor(checkout, PROBED));
  for (const [path, bytes] of modules) repo.write(path, bytes);
  repo.write(REFERENCE, documented());
  const base = repo.commit("first");
  const heads = {} as Record<Edit, string>;
  for (const [name, files] of Object.entries(EDITS)) {
    for (const [path, text] of Object.entries(files)) repo.write(path, text);
    heads[name as Edit] = repo.commit(name);
  }
  return { repo, heads, base };
}

/** A copy of the pilot's study with the template appended, as its first lines say to make one. */
export function privateCopy(
  edit: (text: string) => string = (text) => text,
): string {
  const dir = scratch("private-study");
  cpSync(join(PILOT, "study"), dir, { recursive: true });
  const read = (name: string) => readFileSync(join(dir, name), "utf8");
  const file = join(dir, "study.yaml");
  writeFileSync(
    file,
    edit(`${read("study.yaml")}${read("study.template.yaml")}`),
  );
  return file;
}

/** A host that grants both procedures, a small history and a way to write studies over it. */
export async function studyBed(url?: string): Promise<StudyBed> {
  const host = testHost(url);
  grantPilot(host);
  const { repo, heads, base } = await history();
  const catalog = scratchRepo({ name: "maintenance" });
  cpSync(join(PILOT, "catalog"), catalog.dir, { recursive: true });
  const revision = catalog.commit("the pilot's catalog");
  const section = {
    version: 1,
    repository: REPOSITORY,
    git_dir: repo.gitDir,
    observed_at: "2026-12-16T00:00:00Z",
    range: { end: heads.unowned, base, count: Object.keys(EDITS).length },
    seed: "pilot-v1",
    sample: 30,
    criteria: {
      minimum_pairs: 1,
      most_introduced_alarms: 1,
      least_additions: 2,
    },
    run_minutes: 5,
    catalogs: [{ repository: "example/maintenance", git_dir: catalog.gitDir }],
    ci_run_archive: null,
    model_knowledge_ends: "2025-12-31",
    grader: GRADER,
    sensitive: [],
    development: [],
    known: [
      {
        instance: "service-tests",
        incidents: [heads.unowned],
        clean: [heads.clean],
        controls: [],
      },
    ],
    exclude: [],
  };
  return {
    host,
    repo,
    heads,
    base,
    study(over = {}) {
      const dir = scratch("private-study");
      cpSync(join(PILOT, "study"), dir, { recursive: true });
      const file = join(dir, "study.yaml");
      const procedures = readFileSync(file, "utf8").replace(PIN, revision);
      writeFileSync(
        file,
        `${procedures}${dump({ study: { ...section, ...over } })}`,
      );
      return file;
    },
  };
}

/** What each command prints when it is done. A blocked `prepare` prints no more than its first four. */
export interface Prints {
  prepare: {
    study: string | null;
    procedures: Selection[];
    notes: string[];
    blockers: Blocker[];
    costs: { instance: string; maximum_micros: number }[];
  } & SealResult;
  erase: { study: string; erased: number; walTruncated: boolean };
  run: RunSummary;
  verify: Verification;
  grade: { study: string; created: boolean };
  report: {
    json: string;
    markdown: string;
    verdicts: ({ instance: string } & ProcedureReport["decision"])[];
  };
}

export interface Said {
  exitCode: number;
  stdout: string;
  /** What it printed, as JSON; `null` when it printed nothing. */
  out: unknown;
  /** The refusal on its error stream; `null` when there is none. */
  refusal: { ok: false; code: string; reason: string } | null;
  stderr: string;
}

const parsed = (text: string): unknown =>
  text.trim() === "" ? null : JSON.parse(text);

/** Start one of this directory's tools under `host`'s Jig home. It is not waited for synchronously, since the provider answers from this process. */
export function start(
  host: TestHost,
  tool: "replay.ts" | "store/cli.ts",
  args: readonly string[],
): { stop: () => void; kill: () => void; said: Promise<Said> } {
  const home = join(host.dir, "home");
  mkdirSync(home, { recursive: true });
  const scope = newStageScope();
  const env: Record<string, string | undefined> = {
    ...withoutLeakyGitEnv(process.env),
    HOME: home,
    JIG_HOME: host.dir,
    NO_COLOR: "1",
    [STAGE_SCOPE_ENV]: scope,
  };
  delete env.FORCE_COLOR;
  const child = Bun.spawn(
    [process.execPath, join(ROOT, "tools/procedures", tool), ...args],
    {
      // The host's credential command may not lie in the directory a run starts in.
      cwd: ROOT,
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const read = async (): Promise<Said> => {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    removeStageScope(scope);
    const last = stderr.trim().split("\n").at(-1) ?? "";
    return {
      exitCode,
      stdout,
      out: parsed(stdout),
      refusal: last.startsWith('{"ok":false') ? JSON.parse(last) : null,
      stderr,
    };
  };
  return {
    stop: () => child.kill("SIGTERM"),
    kill: () => child.kill("SIGKILL"),
    said: read(),
  };
}

/** Let the judge decide `decision` on every finding the check gave it, and add `additions`. */
export function judging(
  server: Provider,
  decision: "confirm" | "uncertain" | "dismiss",
  additions: object[] = [],
): void {
  server.respond = (name) => {
    const { messages } = JSON.parse(server.requests.at(-1)?.body ?? "{}");
    const { check, evidence } = JSON.parse(messages[0].content);
    const [first] = Object.keys(evidence);
    const dispositions = check.findings.map(({ id }: { id: string }) => ({
      id,
      decision,
      evidence: [first],
      reason: "An example reason.",
    }));
    return answer(
      JSON.stringify({
        version: 1,
        case: name,
        status: "complete",
        dispositions,
        additions: additions.map((one) => ({ ...one, evidence: [first] })),
      }),
    );
  };
}
