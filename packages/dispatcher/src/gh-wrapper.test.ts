// Scope: every `gh` call shape the dispatcher can build is one the documented
// host wrapper admits, and a call outside the one list is refused.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GH_CALLS,
  ghCall,
  placeholdersOf,
  renderGhCall,
  type GhCallName,
  type GhCallValues,
} from "./gh-calls.ts";
import {
  admissionProblem,
  parseWrapperInvocation,
  WRAPPER_LIMIT,
} from "./gh-wrapper.ts";

const REPO = "example-owner/example-repo";

const VALUES: GhCallValues = {
  repo: REPO,
  item: "12",
  pr: "41",
  perPage: "100",
  page: "1",
  since: "2026-12-16T10:00:00Z",
  query: "query JigRound($ids: [ID!]!) { nodes(ids: $ids) { id } }",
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

test("a repeated GraphQL id is rendered as another flag pair", () => {
  const args = renderGhCall(
    ["api", "graphql", "-f", "query=<query>", "-f", "ids[]=<thread>"],
    VALUES,
  );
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

test("the wrapper invocation names the real gh by an absolute path", () => {
  expect(parseWrapperInvocation(["/usr/bin/gh", "--", "api", "user"])).toEqual({
    kind: "run",
    realGh: "/usr/bin/gh",
    args: ["api", "user"],
  });
  expect(parseWrapperInvocation(["gh", "--", "api", "user"])).toMatchObject({
    kind: "refuse",
  });
  expect(parseWrapperInvocation(["/usr/bin/gh", "api", "user"])).toMatchObject({
    kind: "refuse",
  });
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

test("dispatcher and publisher sources build no gh call outside the one list", () => {
  const direct = /\[\s*["']api["']/;
  const offenders = dispatcherSources(import.meta.dir)
    .filter((file) => direct.test(readFileSync(file, "utf8")))
    .map((file) => file.slice(import.meta.dir.length + 1));
  expect(offenders).toEqual([]);
});
