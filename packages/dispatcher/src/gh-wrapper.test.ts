// Scope: every `gh` call shape the dispatcher can build is one the documented
// host wrapper admits, a call outside the one list is refused, and the host
// runs `gh` only with a vector the list built.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GH_CALLS,
  ghCall,
  ROUND_THREADS_QUERY,
  placeholdersOf,
  renderGhCall,
  type GhArgs,
  type GhCallName,
  type GhCallValues,
} from "./gh-calls.ts";
import { admissionProblem, ghWrapper, WRAPPER_LIMIT } from "./gh-wrapper.ts";
import type { runGh } from "./host/process.ts";

const REPO = "example-owner/example-repo";

const VALUES: GhCallValues = {
  repo: REPO,
  item: "12",
  pr: "41",
  perPage: "100",
  page: "1",
  since: "2026-12-16T10:00:00Z",
  thread: ["thread-1", "thread-2"],
  job: "99",
  run: "12",
  attempt: "1",
  check: "77",
};

const names = Object.keys(GH_CALLS) as GhCallName[];

test("every gh call shape the dispatcher can build is admitted by the wrapper", () => {
  expect(names.length).toBeGreaterThan(0);
  for (const name of names) {
    const args = ghCall(name, VALUES);
    expect({ name, problem: admissionProblem(args) }).toEqual({
      name,
      problem: undefined,
    });
  }
});

test("the follow-up reads that --include adds are admitted", () => {
  for (const name of [
    "followupPullRead",
    "followupIssueRead",
    "followupCommentsRead",
    "followupFiledIssuesRead",
  ] as const) {
    const args = ghCall(name, VALUES);
    expect(args).toContain("--include");
    expect(admissionProblem(args)).toBeUndefined();
  }
});

test("a shape the call list lacks is refused, with the wrapper's limit", () => {
  const refused = admissionProblem([
    "api",
    "--method",
    "POST",
    "repos/example-owner/example-repo/issues",
  ]);
  expect(refused).toContain(WRAPPER_LIMIT);
  expect(
    admissionProblem([
      "api",
      "--method",
      "GET",
      "repos/example-owner/example-repo/actions/secrets",
    ]),
  ).toContain(WRAPPER_LIMIT);
  expect(
    admissionProblem([
      "api",
      "--method",
      "--include",
      "GET",
      "repos/example-owner/example-repo/pulls/41",
    ]),
  ).toContain(WRAPPER_LIMIT);
  expect(
    admissionProblem([
      "api",
      "--paginate",
      "repos/example-owner/example-repo/actions/runs/12/attempts/1/jobs?per_page=100",
    ]),
  ).toContain(WRAPPER_LIMIT);
});

test("a flag set is admitted only before the paths it is listed for", () => {
  expect(
    admissionProblem([
      "api",
      "--paginate",
      "--slurp",
      "repos/example-owner/example-repo/issues/1",
    ]),
  ).toContain(WRAPPER_LIMIT);
  expect(
    admissionProblem(["api", "repos/example-owner/example-repo/pulls/1"]),
  ).toContain(WRAPPER_LIMIT);
  expect(
    admissionProblem([
      "api",
      "--allow-escape-sequences",
      "repos/example-owner/example-repo/actions/jobs/9",
    ]),
  ).toContain(WRAPPER_LIMIT);
});

test("GraphQL is admitted only with the round's own query", () => {
  const ids = ["-f", "ids[]=thread-1"];
  for (const query of [
    'mutation { deleteIssue(input: {issueId: "x"}) { clientMutationId } }',
    "query JigRound($ids: [ID!]!) { nodes(ids: $ids) { id } }",
    `${ROUND_THREADS_QUERY} `,
  ])
    expect(
      admissionProblem(["api", "graphql", "-f", `query=${query}`, ...ids]),
    ).toContain(WRAPPER_LIMIT);
  const round = ghCall("roundThreadsRead", { thread: ["thread-1"] });
  expect(round).toContain(`query=${ROUND_THREADS_QUERY}`);
  expect(admissionProblem(round)).toBeUndefined();
  expect(ROUND_THREADS_QUERY).toContain("... on IssueComment {");
});

test("a repeated GraphQL id is rendered as another flag pair", () => {
  const args = renderGhCall(GH_CALLS.roundThreadsRead, VALUES);
  expect(args.slice(4)).toEqual([
    "-f",
    "ids[]=thread-1",
    "-f",
    "ids[]=thread-2",
  ]);
  expect(admissionProblem(args)).toBeUndefined();
});

test("rendering refuses a missing or empty value", () => {
  expect(() => ghCall("issueRead", { repo: REPO })).toThrow(
    "no value for <item>",
  );
  expect(() => ghCall("issueRead", { repo: REPO, item: "" })).toThrow(
    "no value for <item>",
  );
  expect([...placeholdersOf(GH_CALLS.followupCommentsRead)].sort()).toEqual([
    "item",
    "page",
    "perPage",
    "repo",
  ]);
});

test("every template placeholder has a value in the test", () => {
  for (const name of names)
    for (const placeholder of placeholdersOf(GH_CALLS[name]))
      expect(Object.hasOwn(VALUES, placeholder)).toBe(true);
});

test("the wrapper check answers by its exit status alone", () => {
  const admitted = ghCall("issueRead", VALUES);
  expect(ghWrapper(["--", ...admitted])).toBe(0);
  expect(ghWrapper(["--", "api", "user"])).toBe(1);
  expect(ghWrapper([...admitted])).toBe(2);
});

/** Every TypeScript source of the dispatcher package, tests excluded. */
function dispatcherSources(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...dispatcherSources(path));
    else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      entry.name !== "gh-calls.ts" &&
      entry.name !== "gh-wrapper.ts"
    )
      found.push(path);
  }
  return found;
}

/** The programs other than `gh` the dispatcher starts through `runTool`, by
 * the expression a call site names them with. `gh` is run by `runGh` alone,
 * which takes only a vector `ghCall` built; a new program is added here only
 * once it is known not to be `gh`. */
const NOT_GH = new Set(["program", "config.harness.program", "git"]);
/** `runGh`'s own body, the one place `runTool` is handed `gh`. */
const RUN_GH_BODY = "host/process.ts: runTool(gh";

test("the host runs gh only through runGh, with a vector the one list built", () => {
  const offenders: string[] = [];
  for (const file of dispatcherSources(import.meta.dir)) {
    const source = readFileSync(file, "utf8");
    const at = file.slice(import.meta.dir.length + 1);
    for (const call of source.matchAll(
      /(?<!function )\brunTool\(\s*([^,()]+?)\s*,/g,
    ))
      if (!NOT_GH.has(call[1] ?? ""))
        offenders.push(`${at}: runTool(${call[1]}`);
    if (/\bas\s+GhArgs\b/.test(source)) offenders.push(`${at}: as GhArgs`);
  }
  expect(offenders.filter((one) => one !== RUN_GH_BODY)).toEqual([]);
  expect(offenders).toContain(RUN_GH_BODY);
});

/** `true` when a `From` may be passed where a `To` is asked for. */
type Assignable<From, To> = [From] extends [To] ? true : false;

/** Checked by the type checker: a vector spelled out at a call site is not a
 * `GhArgs`, so `runGh` refuses it, while `ghCall`'s answer is one. */
export const handBuiltVectorIsNoGhArgs: Assignable<string[], GhArgs> = false;
export const ghCallAnswerIsGhArgs: Assignable<
  ReturnType<typeof ghCall>,
  Parameters<typeof runGh>[1]
> = true;
