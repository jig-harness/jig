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
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { FILE_IN_A_MANAGED_REPOSITORY } from "../../../packages/harness/src/skills/do-item/tracker.ts";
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
const SWEEP = ["check-fields", "check", "--issue", "#2", "--yes"];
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
        ["skill", "file-issue", ...SWEEP],
        { cwd: checkout, env: invocationEnv(env) },
      );

    test("filing through the shipped launcher refuses when its repository becomes managed", async () => {
      const fixture = join(checkout, "issue.json");
      writeFileSync(
        fixture,
        JSON.stringify({
          title: "Check the output",
          description: "The result is missing.",
          labels: [],
          type: "bug",
          priority: 2,
          size: "small",
        }),
      );
      const runtime = join(suite.pluginRoot, "runtime");
      const fileIssue = () =>
        runProgram(
          process.execPath,
          [
            "--no-env-file",
            `--config=${join(runtime, "bunfig.toml")}`,
            join(runtime, "standalone-harness.ts"),
            "--",
            "skill",
            "do-item",
            "tracker",
            "create",
            "--input",
            fixture,
          ],
          { cwd: checkout, env: invocationEnv() },
        );
      const otherwise = answer;
      answer = (request) =>
        request.op === "TrackerCreate"
          ? {
              createIssue: {
                issue: {
                  number: 4,
                  url: "https://github.com/acme/app/issues/4",
                },
              },
            }
          : otherwise(request);

      const trees = await records(UNMANAGED, { authorityGeneration: 2 });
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
      expect(refused.stderr).toContain("authority-unverified:");
      expect(refused.stderr).toContain(FILE_IN_A_MANAGED_REPOSITORY);
      expect(written).toEqual([]);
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
