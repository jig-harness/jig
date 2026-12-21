// The real harness program, compiled and installed outside this repository with
// a clean home, running a skill's script that writes to the tracker. Its own
// publication guard (`OP-ID-11`) proves the target through the installation
// record and the person's credential, so this covers what
// `publication.test.ts` and `planning-publications.test.ts` install by hand.
// GitHub is the suite's fake behind the public API's own name.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { git } from "../../plugin/artifact.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { Estate, PERSON, records, UNMANAGED } from "./github-estate.ts";
import { type PublicGitHub, startPublicGitHub } from "./public-github.ts";
import {
  type Home,
  homeEnv,
  installInto,
  type Ran,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";
import { answering, asked, filed, TAXONOMY } from "./tracker-answers.ts";

const API = "https://api.github.com";
const CHECK = ["check-fields", "check", "--issue", "#2"];
const DRAFT = {
  title: "Check the output",
  description: "The result is missing.",
  labels: [],
  type: "bug",
  priority: 2,
  size: "small",
};
const CONFIG = `issue_tracker:
  adapter: github
  github: { repository: acme/app }
  facets:
    type: { store: label }
    priority: { store: label, prefix: "priority: " }
    size: { store: label }
`;

describe.skipIf(skipsOnWindows("file-system", "the fixtures are POSIX"))(
  "jig skill, installed",
  () => {
    let suite: Suite;
    let github: PublicGitHub;
    let estate: Estate;
    let answer: ReturnType<typeof answering>;
    let installed: Home;
    let checkout: string;
    let written: string[];

    beforeAll(async () => {
      suite = await startSuite();
      github = await startPublicGitHub(suite.scratch, (url, init) => {
        const body = typeof init.body === "string" ? init.body : "";
        const request = url.endsWith("/graphql") ? asked(body) : undefined;
        if (!request?.op.startsWith("Tracker"))
          return estate.fake.fetch(url, init);
        if (/^\s*mutation\b/.test(request.query)) written.push(request.op);
        return Promise.resolve(Response.json({ data: answer(request) }));
      });
      checkout = join(suite.scratch, "checkouts", "app");
      mkdirSync(join(checkout, ".config"), { recursive: true });
      git(checkout, ["init", "-q"]);
      git(checkout, [
        "remote",
        "add",
        "origin",
        "https://github.com/acme/app.git",
      ]);
      writeFileSync(join(checkout, ".config", "jig.yaml"), CONFIG);
      writeFileSync(join(checkout, "label-taxonomy.yaml"), TAXONOMY);
      const made = await installInto(suite, "skill", suite.release, {
        forge: `github.com=${API}`,
      });
      expectSpawnExit(made.ran, 0, "jig install");
      installed = made;
      writeFileSync(
        join(dirname(installed.recordFile), "registries.json"),
        JSON.stringify({ registries: [] }),
        { mode: 0o600 },
      );
    }, 120_000);
    afterAll(() => {
      github?.stop();
      suite?.stop();
    });
    beforeEach(() => {
      estate = new Estate();
      estate.nodes = (ids) =>
        ids.map(() => ({
          __typename: "Issue",
          repository: { nameWithOwner: "acme/app" },
        }));
      answer = answering(filed());
      written = [];
    });

    const invocationEnv = (env: Record<string, string> = {}) =>
      homeEnv(suite, installed.home, {
        GH_TOKEN: PERSON,
        JIG_GITHUB_GRAPHQL_URL: `${API}/graphql`,
        ...github.env,
        ...env,
      });

    const sweep = (env: Record<string, string> = {}): Promise<Ran> =>
      runProgram(
        installed.record().harness.path,
        ["skill", "file-issue", ...CHECK, "--yes"],
        { cwd: checkout, env: invocationEnv(env) },
      );

    const launchSkill = (args: string[], cwd = checkout) => {
      const runtime = join(suite.pluginRoot, "runtime");
      return runProgram(
        process.execPath,
        [
          "--no-env-file",
          `--config=${join(runtime, "bunfig.toml")}`,
          join(runtime, "standalone-harness.ts"),
          "--",
          "skill",
          ...args,
        ],
        { cwd, env: invocationEnv() },
      );
    };

    test("a missing draft is not a managed-repository refusal", async () => {
      const missing = await launchSkill([
        "do-item",
        "tracker",
        "create",
        "--input",
        join(checkout, "so its work is the dispatcher's and not a local run's"),
      ]);
      expectSpawnExit(missing, 1, "reading a missing filing draft");
      expect(missing.stderr).toContain("ENOENT");
      expect(missing.stderr).not.toContain("gh issue create");
      expect(written).toEqual([]);
    });

    test("filing through the shipped launcher refuses when its repository becomes managed", async () => {
      const filingCheckout = join(suite.scratch, "checkouts", "filing");
      mkdirSync(join(filingCheckout, ".config"), { recursive: true });
      git(filingCheckout, ["init", "-q"]);
      git(filingCheckout, [
        "remote",
        "add",
        "origin",
        "https://github.com/acme/app.git",
      ]);
      writeFileSync(
        join(filingCheckout, ".config", "jig.yaml"),
        CONFIG.replace("acme/app", "acme/issues"),
      );
      writeFileSync(join(filingCheckout, "label-taxonomy.yaml"), TAXONOMY);
      const fixture = join(filingCheckout, "issue.json");
      writeFileSync(fixture, JSON.stringify(DRAFT));
      const issueRepo = estate.repository("issues", 1002);
      estate.nodes = (ids) =>
        ids.map(() => ({
          __typename: "Repository",
          nameWithOwner: "acme/issues",
        }));
      const fileIssue = () =>
        launchSkill(
          ["do-item", "tracker", "create", "--input", fixture],
          filingCheckout,
        );
      const otherwise = answer;
      answer = (request) =>
        request.op === "TrackerCreate"
          ? {
              createIssue: {
                issue: {
                  number: 4,
                  url: "https://github.com/acme/issues/issues/4",
                },
              },
            }
          : otherwise(request);

      const [empty, ...bindings] = await records(UNMANAGED, {
        authorityGeneration: 2,
      });
      const issueBinding = recordText(UNMANAGED);
      const trees = [
        empty as Record<string, string>,
        ...bindings.map((branch) => ({
          ...branch,
          [`repos/${issueRepo.id}.json`]: issueBinding,
        })),
      ];
      const registry = estate.registry(trees.slice(0, 2));
      const filedIssue = await fileIssue();
      expectSpawnExit(filedIssue, 0, "filing an unmanaged issue");
      expect(written).toEqual(["TrackerCreate"]);

      written.length = 0;
      seed(
        registry,
        trees.slice(2),
        registry.refs.get("refs/heads/main") ?? null,
      );
      const refused = await fileIssue();
      expectSpawnExit(refused, 9, "filing an issue in a managed repository");
      const refusalAt = refused.stderr.indexOf("authority-unverified:");
      const handoffAt = refused.stderr.indexOf(
        "jig skill file-issue validate-labels",
      );
      expect(refusalAt).toBeGreaterThanOrEqual(0);
      expect(handoffAt).toBeGreaterThan(refusalAt);
      expect(refused.stderr.slice(handoffAt)).toContain(
        'validate-labels --check-tracker --input "<draft.json>"',
      );
      expect(refused.stderr).toContain(
        'jig skill do-item tracker search -- "<text>"',
      );
      expect(refused.stderr).toContain(
        "jig skill do-item tracker facet-stores",
      );
      expect(refused.stderr).toContain(
        "github.com/acme/app: it is managed by a hub",
      );
      expect(refused.stderr).toContain(
        "gh issue create --repo github.com/acme/issues",
      );
      expect(refused.stderr).toContain("--label");
      expect(refused.stderr).toContain(
        'jig skill file-issue check-fields check --issue "<key>"',
      );
      expect(written).toEqual([]);
    }, 60_000);

    test("the filing checks read the managed tracker and send no mutations", async () => {
      estate.registry(await records({}));
      const fixture = join(checkout, "preflight.json");
      writeFileSync(fixture, JSON.stringify(DRAFT));
      const reads: string[] = [];
      const otherwise = answer;
      answer = (request) => {
        reads.push(request.op);
        if (request.op === "TrackerFacetOwner")
          return {
            repository: { owner: { __typename: "User", login: "acme" } },
          };
        if (request.op === "TrackerSearch") {
          expect(request.variables.q).toBe(
            'repo:acme/app is:issue in:title,body "--output"',
          );
          const issue = otherwise({
            ...request,
            op: "TrackerIssue",
            variables: { number: 1 },
          }) as { repository: { issue: unknown } };
          return {
            search: {
              issueCount: 1,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [issue.repository.issue],
            },
          };
        }
        return otherwise(request);
      };

      const validation = await launchSkill([
        "file-issue",
        "validate-labels",
        "--check-tracker",
        "--input",
        fixture,
      ]);
      expectSpawnExit(validation, 0, "validating the filing draft");
      expect(validation.stdout).toMatch(/^VALID\b/);
      expect(reads).toContain("TrackerLabels");

      const search = await launchSkill([
        "do-item",
        "tracker",
        "search",
        "--include-closed",
        "--",
        "--output",
      ]);
      expectSpawnExit(search, 0, "searching for duplicate candidates");
      expect(JSON.parse(search.stdout)).toMatchObject([{ identifier: "#1" }]);

      const stores = await launchSkill(["do-item", "tracker", "facet-stores"]);
      expectSpawnExit(stores, 0, "inspecting facet stores");
      expect(JSON.parse(stores.stdout)).toMatchObject({
        facets: [
          { facet: "type", store: "label" },
          { facet: "priority", store: "label" },
          { facet: "size", store: "label" },
        ],
        discovery: {
          status: "none",
          reason: expect.stringContaining("acme/app"),
        },
      });

      const fields = await launchSkill(["file-issue", ...CHECK]);
      expectSpawnExit(fields, 0, "checking one issue without --yes");
      expect(fields.stdout).toContain("#2, missing type");
      expect(written).toEqual([]);
      expect(estate.fake.defects).toEqual([]);
    }, 60_000);

    test("writes to an unmanaged repository, with the public API's address named", async () => {
      estate.registry(await records(UNMANAGED));
      const ran = await sweep();
      expectSpawnExit(ran, 0, "the check of one issue");
      expect(written.length).toBeGreaterThanOrEqual(2);
      expect(estate.fake.defects).toEqual([]);
    }, 60_000);

    test("sends nothing to a managed one", async () => {
      estate.registry(await records({}));
      const ran = await sweep();
      expectSpawnExit(ran, 1, "a refused check");
      expect(ran.stderr).toContain("authority-unverified: ");
      expect(ran.stderr).toContain("it is managed by a hub");
      expect(written).toEqual([]);
    }, 60_000);

    test("sends nothing when a variable names another API", async () => {
      estate.registry(await records(UNMANAGED));
      const ran = await sweep({ JIG_GITHUB_API_URL: "https://other.example" });
      expectSpawnExit(ran, 1, "a refused check");
      expect(ran.stderr).toContain("JIG_GITHUB_API_URL is set");
      expect(written).toEqual([]);
    }, 60_000);
  },
);
