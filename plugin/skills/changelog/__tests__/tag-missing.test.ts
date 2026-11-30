import { expect, test } from "bun:test";
import { type Gh, github } from "../scripts/hosting.ts";
import { runStatus } from "../scripts/status.ts";
import { commit, repository } from "./scratch.ts";
import { captured, changelog, config, env, head, plan } from "./tag-fixture.ts";

test("a missing required job waits for its workflow, then fails without holding later tags", () => {
  const workflow = ".github/workflows/verify.yml";
  const root = repository({
    "CHANGELOG.md": changelog("1.2.0"),
    ".config/jig.yaml":
      config() +
      "\nrepository:\n  base_branch: main\nci:\n  required_checks: [verify]\n",
    [workflow]: "name: Build and verify\njobs:\n  final:\n    name: verify\n",
    ".github/workflows/other.yml": [
      "jobs:",
      "  unrelated: {}",
      "  build:",
      `    name: Build \${{ matrix.os }}`,
      "    strategy: { matrix: { os: [linux, windows] } }",
      "  latest:",
      "    uses: ./.github/workflows/channels.yml",
    ].join("\n"),
    ".github/workflows/conditional.yml": `jobs:\n  choose:\n    name: \${{ github.event_name == 'push' && 'verify' || 'other' }}\n`,
  });
  commit(root, { "CHANGELOG.md": changelog("1.3.0", "1.2.0") }, "release 1.3");
  const missing = head(root);
  commit(
    root,
    { "CHANGELOG.md": changelog("1.4.0", "1.3.0", "1.2.0") },
    "release 1.4",
  );
  const url = "https://github.com/example/project/actions/runs/42";
  let status = "in_progress";
  let path = workflow;
  let concurrent = ".github/workflows/other.yml";
  let concurrentEvent = "push";
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/check-runs"))
      return JSON.stringify([
        {
          check_runs: endpoint.includes(missing)
            ? []
            : [{ name: "verify", status: "completed", conclusion: "success" }],
        },
      ]);
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 42,
              path,
              event: "push",
              status,
              conclusion: "failure",
              html_url: url,
            },
            {
              id: 43,
              path: concurrent,
              event: concurrentEvent,
              status: "in_progress",
            },
          ],
        },
      ]);
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    return null;
  };
  const host = github(root, gh);
  expect(plan(root, host).versions.map((v) => v.state)).toEqual([
    "pending",
    "pending",
  ]);
  status = "completed";
  path = ".github/workflows/other.yml";
  expect(plan(root, host).versions.map((v) => v.state)).toEqual([
    "pending",
    "pending",
  ]);
  path = workflow;
  concurrent = ".github/workflows/conditional.yml";
  expect(plan(root, host).versions.map((v) => v.state)).toEqual([
    "pending",
    "pending",
  ]);
  concurrent = "dynamic/pages/pages-build-deployment";
  expect(plan(root, host).versions.map((v) => v.state)).toEqual([
    "pending",
    "pending",
  ]);
  concurrent = workflow;
  concurrentEvent = "workflow_dispatch";
  expect(plan(root, host).versions.map((v) => v.state)).toEqual([
    "pending",
    "pending",
  ]);
  concurrent = ".github/workflows/other.yml";
  concurrentEvent = "push";
  const result = plan(root, host);
  expect(result.versions.map((v) => v.state)).toEqual(["failed", "ready"]);
  expect(result.versions[0]?.checks).toMatchObject([
    {
      name: "verify",
      verdict: "failed",
      url,
      detail: expect.stringContaining("never reported"),
    },
  ]);
  const report = captured(() =>
    runStatus(root, true, env(), host, () => new Set(["v1.2.0"])),
  );
  expect(report.code).toBe(1);
  expect(report.text).toContain(url);
});

test("only a completed push run with the workflow's documented path proves a check missing", () => {
  const path = ".github/workflows/verify.yml";
  const root = repository({
    [path]: "jobs:\n  verify: {}\n",
  });
  let event = "workflow_dispatch";
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 42,
              path: `${path}@feature/config.yml`,
              event,
              status: "completed",
              html_url: "https://example.test/runs/42",
            },
          ],
        },
      ]);
    if (endpoint.includes("/check-runs")) return '[{"check_runs":[]}]';
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  const required = [{ name: "verify", apps: [] }];

  expect(github(root, gh).commitChecks(head(root), required)).toEqual({
    known: true,
    value: [],
  });

  event = "push";
  expect(github(root, gh).commitChecks(head(root), required)).toMatchObject({
    known: true,
    value: [
      {
        name: "verify",
        outcome: "failed",
        conclusion: expect.stringContaining("never reported"),
      },
    ],
  });
});

test("a workflow filename containing @ is not split as part of its ref", () => {
  const path = ".github/workflows/verify.yml@extra.yml";
  const root = repository({
    [path]: "jobs:\n  verify: {}\n",
  });
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 42,
              path: `${path}@main`,
              event: "push",
              status: "completed",
              html_url: "https://example.test/runs/42",
            },
          ],
        },
      ]);
    if (endpoint.includes("/check-runs")) return '[{"check_runs":[]}]';
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    throw new Error(`unexpected endpoint ${endpoint}`);
  };

  expect(
    github(root, gh).commitChecks(head(root), [{ name: "verify", apps: [] }]),
  ).toMatchObject({
    known: true,
    value: [{ name: "verify", outcome: "failed" }],
  });
});

test("an exact workflow path wins over a shorter path with a matching ref", () => {
  const short = ".github/workflows/build.yml";
  const path = `${short}@feature.yml`;
  const root = repository({
    [short]: "jobs:\n  other: {}\n",
    [path]: "jobs:\n  verify: {}\n",
  });
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 42,
              path,
              event: "push",
              status: "completed",
              html_url: "https://example.test/runs/42",
            },
          ],
        },
      ]);
    if (endpoint.includes("/check-runs")) return '[{"check_runs":[]}]';
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    throw new Error(`unexpected endpoint ${endpoint}`);
  };

  expect(
    github(root, gh).commitChecks(head(root), [{ name: "verify", apps: [] }]),
  ).toMatchObject({
    known: true,
    value: [{ name: "verify", outcome: "failed" }],
  });
});

test("a matrix job and a reusable workflow caller do not own their bare names", () => {
  const path = ".github/workflows/test.yml";
  const root = repository({
    [path]: [
      "jobs:",
      "  lint:",
      "    strategy:",
      "      matrix:",
      "        os: [linux, windows]",
      "  deploy:",
      "    uses: ./.github/workflows/reusable.yml",
    ].join("\n"),
  });
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 1,
              path,
              event: "push",
              status: "completed",
              html_url: "https://example.test/runs/1",
            },
          ],
        },
      ]);
    if (endpoint.includes("/check-runs")) return '[{"check_runs":[]}]';
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  expect(
    github(root, gh).commitChecks(head(root), [
      { name: "lint", apps: [] },
      { name: "deploy", apps: [] },
    ]),
  ).toEqual({ known: true, value: [] });
});

test("a completed run with no jobs needs evidence of the pinned Actions app", () => {
  const path = ".github/workflows/test.yml";
  const companion = {
    id: 2,
    path: ".github/workflows/other.yml",
    status: "in_progress",
    check_suite_id: 8,
  };
  const root = repository({
    [path]: "jobs:\n  verify: {}\n  lint: {}\n",
    [companion.path]: "jobs:\n  unrelated: {}\n",
  });
  let companionChecks = [
    { name: "unrelated", app: { id: 123 }, check_suite: { id: 8 } },
  ];
  const gh: Gh = (args) => {
    const endpoint = args.at(-1) ?? "";
    if (endpoint.includes("/actions/runs"))
      return JSON.stringify([
        {
          workflow_runs: [
            {
              id: 1,
              path,
              event: "push",
              status: "completed",
              html_url: "https://example.test/runs/1",
              check_suite_id: 7,
            },
            companion,
          ],
        },
      ]);
    if (endpoint.includes("/check-runs"))
      return JSON.stringify([{ check_runs: companionChecks }]);
    if (endpoint.includes("/status")) return '[{"statuses":[]}]';
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  const verify = (app: number) => {
    const answer = github(root, gh).commitChecks(head(root), [
      { name: "verify", apps: [app] },
    ]);
    expect(answer.known).toBe(true);
    return (
      answer.known && answer.value.find((check) => check.name === "verify")
    );
  };
  expect(verify(123)).toMatchObject({ app: 123, outcome: "failed" });
  expect(verify(456)).toBeUndefined();
  companionChecks = [
    { name: "external", app: { id: 123 }, check_suite: { id: 9 } },
  ];
  expect(verify(123)).toBeUndefined();
  companionChecks = [];
  expect(verify(123)).toBeUndefined();
});
