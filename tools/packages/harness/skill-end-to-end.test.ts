// The real harness program, compiled and installed outside this repository with
// a clean home, running a skill's script that writes to the tracker. Its own
// publication guard (`OP-ID-11`) proves the target through the installation
// record and the person's credential, so this covers what
// `publication.test.ts` and `planning-publications.test.ts` install by hand.
// GitHub is the suite's fake behind the public API's own name.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { recordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { git } from "../../plugin/artifact.ts";
import { seed } from "../source-bindings/github-registry.ts";
import {
  Estate,
  labelId,
  NAMED,
  PERSON,
  records,
  UNMANAGED,
} from "./github-estate.ts";
import { repoIssue } from "./plan-epic/adapter-github-fixtures.ts";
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
import {
  type Asked,
  answering,
  asked,
  filed,
  TAXONOMY,
} from "./tracker-answers.ts";

const API = "https://api.github.com";
const CHECK = ["check-fields", "check", "--issue", "#2"];
/** The configuration, with the labels it says only a person sets. */
const byHand = (labels: string[]): string =>
  CONFIG.replace(
    "  adapter: github\n",
    (line) => `${line}  by_hand_labels: ${JSON.stringify(labels)}\n`,
  );
/** The label taxonomy with the priorities too, which a managed repository's has to hold. */
const WITH_PRIORITIES = JSON.stringify({
  ...JSON.parse(TAXONOMY),
  categories: [
    { id: "priority", prefix: "priority: ", labels: [{ id: "high" }] },
  ],
});
const MANAGED = "it is managed by a hub";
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
autonomy: { max_level: unattended }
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
        const data = answer(request);
        return Promise.resolve(
          Response.json(
            data instanceof Error
              ? { errors: [{ type: "UNPROCESSABLE", message: data.message }] }
              : { data },
          ),
        );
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
        JSON.stringify(NAMED()),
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
        // The checkout's remotes are read with Git itself; the suite's own is a decoy.
        PATH: [dirname(suite.git), suite.decoys].join(delimiter),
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

    const launchSkill = (
      args: string[],
      cwd = checkout,
      env: Record<string, string> = {},
    ) => {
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
        { cwd, env: invocationEnv(env) },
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

    test("filing through the shipped launcher goes on when its repository becomes managed", async () => {
      const filingCheckout = join(suite.scratch, "checkouts", "filing");
      mkdirSync(join(filingCheckout, ".config"), { recursive: true });
      git(filingCheckout, ["init", "-q"]);
      git(filingCheckout, [
        "remote",
        "add",
        "origin",
        "https://github.com/acme/app.git",
      ]);
      const config = byHand([]).replace("acme/app", "acme/issues");
      writeFileSync(join(filingCheckout, ".config", "jig.yaml"), config);
      writeFileSync(join(filingCheckout, "label-taxonomy.yaml"), TAXONOMY);
      const fixture = join(filingCheckout, "issue.json");
      writeFileSync(fixture, JSON.stringify(DRAFT));
      const issueRepo = estate.repository("issues", 1002);
      for (const name of ["acme/app", "acme/issues"]) {
        estate.branchFiles.set(`${name}:.config/jig.yaml`, config);
        estate.branchFiles.set(`${name}:label-taxonomy.yaml`, WITH_PRIORITIES);
      }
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
      const url = "https://github.com/acme/issues/issues/4";
      const otherwise = answer;
      answer = (request) =>
        request.op === "TrackerCreate"
          ? { createIssue: { issue: { number: 4, url } } }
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
      const managed = await fileIssue();
      expectSpawnExit(managed, 0, "filing an issue in a managed repository");
      expect(managed.stdout).toBe(filedIssue.stdout);
      expect(written).toEqual(["TrackerCreate"]);
      expect(estate.fake.defects).toEqual([]);
    }, 60_000);

    describe("in a repository that a hub manages", () => {
      const HUB_TAXONOMY = JSON.stringify({
        ...JSON.parse(WITH_PRIORITIES),
        types: [...JSON.parse(TAXONOMY).types, { id: "epic" }],
        categories: [
          ...JSON.parse(WITH_PRIORITIES).categories,
          {
            id: "hub",
            prefix: "hub:",
            labels: [{ id: "note" }, { id: "routine" }],
          },
        ],
      });
      let repo: ReturnType<typeof filed>;
      let sent: Record<string, unknown>[];
      let failing: string | undefined;
      /** What GitHub answers a request with in place of its usual answer. */
      let instead: (request: Asked) => object | undefined;
      let related: unknown[];

      beforeEach(async () => {
        estate.registry(await records({}));
        estate.branchFiles.set(
          "acme/app:.config/jig.yaml",
          byHand(["hub:routine"]),
        );
        estate.branchFiles.set("acme/app:label-taxonomy.yaml", HUB_TAXONOMY);
        writeFileSync(join(checkout, "label-taxonomy.yaml"), HUB_TAXONOMY);
        repo = filed();
        for (const label of ["hub:note", "hub:routine", "stray"])
          repo.labels.add(label);
        sent = [];
        related = [];
        failing = undefined;
        instead = () => undefined;
        const otherwise = answering(repo);
        answer = (request) => {
          const { op, variables } = request;
          if (op === failing) return new Error("the forge failed");
          const other = instead(request);
          if (other !== undefined) return other;
          if (op === "TrackerIssue" && variables.name === "other") {
            const { issue } = (
              otherwise(request) as { repository: { issue: object } }
            ).repository;
            const repository = { nameWithOwner: "acme/other" };
            return { repository: { issue: { ...issue, repository } } };
          }
          if (op === "TrackerAddRelatesTo") {
            related.push(variables);
            return { addRelatesTo: { clientMutationId: null } };
          }
          if (op !== "TrackerCreate") return otherwise(request);
          const input = variables.input as Record<string, unknown>;
          sent.push(input);
          const number = repo.issues.size + 1;
          repo.issues.set(
            number,
            repoIssue(number, { title: String(input.title) }),
          );
          return {
            createIssue: {
              issue: {
                id: `I_${number}`,
                number,
                url: `https://github.com/acme/app/issues/${number}`,
              },
            },
          };
        };
      });
      afterEach(() => {
        writeFileSync(join(checkout, "label-taxonomy.yaml"), TAXONOMY);
        expect(estate.fake.defects).toEqual([]);
      });

      const input = (name: string, value: unknown): string => {
        const path = join(checkout, `${name}.json`);
        writeFileSync(path, JSON.stringify(value));
        return path;
      };
      const readIssue = (number: number) =>
        (
          repo.answer({
            op: "TrackerIssue",
            variables: { number },
          } as never) as { repository: { issue: object } }
        ).repository.issue;
      const tracker = (...args: string[]) =>
        launchSkill(["do-item", "tracker", ...args]);
      const create = (more: object = {}) =>
        tracker("create", "--input", input("draft", { ...DRAFT, ...more }));

      test("an epic and its child are filed whole, with a blocker and a related issue", async () => {
        const epic = await create({ type: "epic", labels: ["hub:note"] });
        expectSpawnExit(epic, 0, "filing the epic");
        expect(JSON.parse(epic.stdout).identifier).toBe("#4");
        const child = await create({
          parent: "#4",
          labels: ["hub:note"],
          blockedBy: ["#1", "1"],
          related: ["#2"],
        });
        expectSpawnExit(child, 0, "filing the child");
        expect(JSON.parse(child.stdout)).toEqual({
          identifier: "#5",
          url: "https://github.com/acme/app/issues/5",
          relations: [
            { type: "blocked_by", issue: "#1" },
            { type: "related", issue: "#2" },
          ],
        });
        expect(written).toEqual([
          "TrackerCreate",
          "TrackerCreate",
          "TrackerAddBlockedBy",
          "TrackerAddRelatesTo",
        ]);
        expect(sent[1]).toEqual({
          repositoryId: "R_1",
          title: DRAFT.title,
          body: DRAFT.description,
          labelIds: ["hub:note", "bug", "small", "priority: high"].map(labelId),
          parentIssueId: "I_4",
        });
        expect(repo.get(5).blockedBy).toEqual([1]);
        expect(related).toEqual([{ issueId: "I_5", relatedIssueId: "I_2" }]);
      }, 60_000);

      test.each([
        [
          "a label set by hand",
          { labels: ["hub:routine"] },
          "set by hand only",
        ],
        ["a label outside the taxonomy", { labels: ["stray"] }, "taxonomy"],
        [
          "a parent in another repository",
          { parent: "acme/other#1" },
          "acme/other#1",
        ],
        [
          "a blocker in another repository",
          { blockedBy: ["acme/other#1"] },
          "acme/other#1",
        ],
      ])(
        "%s is refused before anything is written",
        async (_name, more, said) => {
          const refused = await create(more);
          expectSpawnExit(refused, 3, "a draft that may not be filed");
          expect(refused.stderr).toContain(said);
          expect(written).toEqual([]);
        },
        60_000,
      );

      test.each(["assignee", "milestone", "blocks"])(
        "an %s is no part of a draft",
        async (key) => {
          const refused = await create({ [key]: "planner" });
          expectSpawnExit(refused, 2, `a draft with an ${key}`);
          expect(refused.stderr).toContain(`unknown key '${key}'`);
          expect(written).toEqual([]);
        },
        60_000,
      );

      test("a parent is taken by its address, and only by one on GitHub", async () => {
        const away = "https://forge.example/acme/app/issues/1";
        const refused = await create({ parent: away });
        expectSpawnExitNot(refused, 0);
        expect(refused.stderr).toContain("not a GitHub issue key");
        expect(written).toEqual([]);
        const parent = "https://github.com/acme/app/issues/1";
        expectSpawnExit(await create({ parent }), 0, "a parent by address");
        expect(sent[0]?.parentIssueId).toBe("I_1");
      }, 60_000);

      test("a blocker that does not exist files nothing", async () => {
        const refused = await create({ blockedBy: ["#99"] });
        expectSpawnExit(refused, 3, "a draft with a mistyped blocker");
        expect(refused.stderr).toContain("issue #99 does not exist");
        expect(written).toEqual([]);
      }, 60_000);

      test("a create that fails is sent once and says why, and a new one files", async () => {
        failing = "TrackerCreate";
        const failed = await create();
        expectSpawnExitNot(failed, 0);
        expect(failed.stderr).toContain("the forge failed");
        expect(failed.stderr).not.toContain(MANAGED);
        expect(written).toEqual(["TrackerCreate"]);
        expect(sent).toEqual([]);

        failing = undefined;
        expectSpawnExit(await create(), 0, "filing again");
        expect(sent).toHaveLength(1);
      }, 60_000);

      const answered = (number: number, more: object = {}) => ({
        createIssue: {
          issue: {
            id: `I_${number}`,
            number,
            url: `https://github.com/acme/app/issues/${number}`,
            ...more,
          },
        },
      });
      const OTHER = "https://github.com/acme/other/issues/1";
      test.each([
        [
          "is in another repository",
          answered(1, { id: "I_OTHER", url: OTHER }),
          "it filed acme/other#1, not #1",
        ],
        ["is the parent", answered(1), "names as another issue"],
        ["is a blocker", answered(3), "names as another issue"],
        ["is another issue", answered(2), "with another title"],
        ["has no ID", answered(2, { id: null }), "does not say which issue"],
        ["has no address", answered(2, { url: null }), "does not say which"],
      ])(
        "no relation is recorded when the issue GitHub answers with %s",
        async (_name, answer, said) => {
          instead = ({ op }) => (op === "TrackerCreate" ? answer : undefined);
          const draft = { parent: "#1", blockedBy: ["#3"] };
          const half = await create(draft);
          expectSpawnExit(half, 13, "a filing that left a relation out");
          expect(half.stderr).toContain("do not file it again");
          expect(half.stderr).toContain("- blocked by #3: ");
          expect(half.stderr).toContain(said);
          expect(written).toEqual(["TrackerCreate"]);
        },
        60_000,
      );

      test("no relation is recorded when the new issue's key leads to another one", async () => {
        instead = ({ op, variables }) => {
          if (op !== "TrackerIssue" || variables.number !== 4) return undefined;
          const issue = { ...readIssue(4), id: "I_2" };
          return { repository: { issue } };
        };
        const half = await create({ blockedBy: ["#1"] });
        expectSpawnExit(half, 13, "a filing that left a relation out");
        expect(half.stderr).toContain("as I_4 and now shows I_2 as #4");
        expect(written).toEqual(["TrackerCreate"]);
      }, 60_000);

      test("a relation that fails leaves one issue and is named", async () => {
        failing = "TrackerAddBlockedBy";
        const half = await create({ blockedBy: ["#1"], related: ["#2"] });
        expectSpawnExit(half, 13, "a filing that left a relation out");
        expect(half.stderr).toContain("#4 is filed; do not file it again");
        expect(half.stderr).toContain("- blocked by #1: ");
        expect(half.stderr).not.toContain("related to #2");
        expect(JSON.parse(half.stdout)).toMatchObject({
          identifier: "#4",
          relations: [{ type: "related", issue: "#2" }],
          missing: [{ type: "blocked_by", issue: "#1" }],
        });
        expect(sent).toHaveLength(1);
        expect(repo.issues.size).toBe(4);
      }, 60_000);

      test.each([
        ["update", ["update", "#1", "--input", "patch.json"]],
        ["relate", ["relate", "#1", "blocks", "#3"]],
        ["a relation", ["relate", "#1", "related", "#3"]],
        ["a duplicate", ["relate", "#1", "duplicate", "#3"]],
        ["a comment", ["comment", "#1", "--body-file", "body.md"]],
        ["a close", ["transition", "#1", "done"]],
      ])(
        "%s is still refused",
        async (_name, args) => {
          writeFileSync(join(checkout, "patch.json"), '{"title":"Other"}');
          writeFileSync(join(checkout, "body.md"), "A comment.\n");
          const refused = await tracker(...args);
          expectSpawnExitNot(refused, 0);
          expect(refused.stderr).toContain(MANAGED);
          expect(written).toEqual([]);
        },
        60_000,
      );

      test("an agent working for the hub files nothing", async () => {
        const refused = await runProgram(
          installed.record().harness.path,
          [
            "skill",
            "do-item",
            "tracker",
            "create",
            "--input",
            input("draft", DRAFT),
          ],
          { cwd: checkout, env: invocationEnv({ JIG_MANAGED_WORKER: "1" }) },
        );
        expectSpawnExitNot(refused, 0);
        expect(refused.stderr).toContain("effect-forbidden");
        expect(written).toEqual([]);
      }, 60_000);
    });

    test.each(["attended", "unattended"])(
      "confirm-step answers the same with a hub as without one, %s",
      async (level) => {
        const answers: string[] = [];
        for (const mode of [UNMANAGED, {}]) {
          estate = new Estate();
          estate.registry(await records(mode));
          const ran = await launchSkill(
            [
              ...["file-issue", "confirm-step", "--skill", "file-issue"],
              ...["--pr", "https://github.com/acme/app/pull/3", "--why", "x"],
            ],
            checkout,
            { JIG__AUTONOMY__LEVEL: level },
          );
          expectSpawnExit(ran, 0, "the confirm step");
          answers.push(ran.stdout);
        }
        expect(answers[1]).toBe(answers[0] as string);
        expect(answers[0]).toContain(`autonomy: ${level}`);
      },
      60_000,
    );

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
