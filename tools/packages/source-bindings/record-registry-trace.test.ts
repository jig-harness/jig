// Scope: the registry trace recorder over the fake GitHub: the repositories
// it agrees to change, the steps of a run whose GitHub behaves, the failure
// of each step whose GitHub does not, and what a trace leaves out.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { FakeGitHub, type FakeRequest } from "./fake-github.ts";
import { FakeRepository, type Role } from "./fake-repository.ts";
import { seed } from "./github-registry.ts";
import { recordTrace } from "./record-registry-trace.ts";
import { type RegistryTrace, STEPS } from "./registry-trace.ts";
import { traceText } from "./trace-requests.ts";

const OWNER = { login: "example-owner", id: 900_100_200 };
const NAME = "jig-disposable-registry";
const TOKEN = "example-token";
const BRANCH = "refs/heads/registry";
const START_MS = 1_700_000_000_000;

type Hook = NonNullable<FakeGitHub["hook"]>;

/** A disposable repository with one commit, which the default and the registry branch hold, and no rules, and the command run against it. */
function disposable(options: { role?: Role; name?: string } = {}) {
  const { role = "admin", name = NAME } = options;
  const repository = new FakeRepository({
    id: 400_500_600,
    name,
    owner: OWNER,
  });
  const [commit] = seed(repository, [
    { "README.md": "A disposable registry.\n" },
  ]);
  repository.refs.set(BRANCH, String(commit));
  const fake = new FakeGitHub([repository], { [TOKEN]: { ...OWNER, role } });
  const printed: string[] = [];
  const files = new Map<string, string>();
  const run = (
    args = [`${OWNER.login}/${name}`, "--out", "trace.json"],
    token = TOKEN,
  ) =>
    recordTrace(args, token, {
      fetch: fake.fetch,
      transport: {
        record: () => undefined,
        now: () => START_MS,
        wait: () => Promise.resolve(),
      },
      nowMs: () => START_MS,
      print: (line) => printed.push(line),
      write: (file, text) => files.set(file, text),
    });
  const trace = (): RegistryTrace =>
    JSON.parse(files.get("trace.json") ?? "null");
  return { repository, fake, printed, files, run, trace };
}

const heldSteps = (trace: RegistryTrace) =>
  trace.steps.map(({ step, held }): [string, boolean] => [step, held]);
const names = STEPS.map(({ name }) => name);

describe("recording a registry trace", () => {
  test("a run whose every step behaves leaves the whole trace, and the branch protected", async () => {
    const { repository, fake, run, trace, printed } = disposable();
    const status = await run();
    expect(heldSteps(trace())).toEqual(names.map((name) => [name, true]));
    expect([status, trace().held]).toEqual([0, true]);
    expect(fake.defects).toEqual([]);
    expect(repository.rulesets).toEqual([
      expect.objectContaining({ enforcement: "active", bypass_actors: [] }),
    ]);
    // The plan comes before the first change.
    for (const name of names)
      expect(printed.findIndex((line) => line.includes(name))).toBeLessThan(
        printed.findIndex((line) => line.startsWith("held: ")),
      );
  });

  test("the trace keeps what was asked, the status and the fields that matter", async () => {
    const { run, trace } = disposable();
    await run();
    const { steps } = trace();
    const requests = (step: number) => steps[step]?.requests ?? [];
    expect(requests(0)).toContainEqual({
      method: "POST",
      route: `repos/<owner>/${NAME}/rulesets`,
      sent: expect.objectContaining({ enforcement: "active" }),
      status: 201,
      answer: expect.objectContaining({ id: 70, bypass_actors: [] }),
    });
    const stale = requests(3).filter(
      ({ operation }) => operation === "JigRegistryUpdate",
    );
    expect(stale).toEqual([
      expect.objectContaining({
        status: 200,
        answer: { data: { updateRefs: {} } },
      }),
      expect.objectContaining({
        status: 200,
        answer: {
          errors: [{ message: expect.stringContaining("went wrong") }],
        },
      }),
    ]);
    const rewrites = requests(4).filter(({ method }) => method !== "POST");
    expect(
      rewrites.map(({ method, status, answer }) => [method, status, answer]),
    ).toEqual([
      ["GET", 200, expect.objectContaining({ permissions: { admin: true } })],
      ["PATCH", 422, expect.objectContaining({ status: "422" })],
      ["DELETE", 422, expect.objectContaining({ status: "422" })],
    ]);
  });

  test("a second run on the same repository adds no ruleset and holds too", async () => {
    const { repository, run, trace } = disposable();
    await run();
    expect(await run()).toBe(0);
    expect(trace().held).toBe(true);
    expect(repository.rulesets).toHaveLength(1);
  });

  test("a registry branch the repository does not have yet is started", async () => {
    const { repository, run, trace } = disposable();
    const args = [`${OWNER.login}/${NAME}`, "--out", "trace.json"];
    expect(await run([...args, "--branch", "fresh/main"])).toBe(0);
    expect(trace().branch).toBe("fresh/main");
    expect(repository.refs.has("refs/heads/fresh/main")).toBe(true);
  });
});

describe("a GitHub that does not behave", () => {
  const isUpdate = ({ operation }: FakeRequest) =>
    operation === "JigRegistryUpdate";
  const updateOf = ({ body }: FakeRequest) => {
    const { input } = body.variables as {
      input: { refUpdates: { name: string; afterOid: string }[] };
    };
    return input.refUpdates[0] as { name: string; afterOid: string };
  };

  const broken: [string, number, (repository: FakeRepository) => Hook][] = [
    [
      "does not create the ruleset",
      0,
      () => (request, serve) =>
        request.route.endsWith("/rulesets") ? Response.json({}) : serve(),
    ],
    [
      "loses the activation",
      1,
      () => (request, serve) =>
        isUpdate(request)
          ? Response.json({ data: { updateRefs: {} } })
          : serve(),
    ],
    [
      "lets both contenders' updates land",
      2,
      (repository) => {
        let updates = 0;
        return (request, serve) => {
          if (!isUpdate(request)) return serve();
          updates += 1;
          if (updates !== 3) return serve();
          const { name, afterOid } = updateOf(request);
          repository.refs.set(name, afterOid);
          return Response.json({ data: { updateRefs: {} } });
        };
      },
    ],
    [
      "takes a fast-forward for a compare-and-swap",
      3,
      (repository) => (request, serve) => {
        const trace = JSON.stringify(request.body).includes("trace/");
        if (trace || !isUpdate(request)) return serve();
        const { name, afterOid } = updateOf(request);
        const head = repository.refs.get(name) as string;
        const forward = repository
          .history(afterOid)
          .some(({ oid }) => oid === head);
        if (!forward) return serve();
        repository.refs.set(name, afterOid);
        return Response.json({ data: { updateRefs: {} } });
      },
    ],
    [
      "lets an administrator force the branch back",
      4,
      (repository) => (request, serve) => {
        if (request.method !== "PATCH") return serve();
        repository.refs.set(BRANCH, String(request.body.sha));
        return Response.json({ ref: BRANCH });
      },
    ],
    [
      "says it refused a deletion it made",
      4,
      (repository) => (request, serve) => {
        const answer = serve();
        if (request.method === "DELETE") repository.refs.delete(BRANCH);
        return answer;
      },
    ],
    [
      "goes on reporting the rules of a ruleset some may bypass",
      5,
      () => async (request, serve) => {
        const answer = serve();
        if (!/rulesets\/70$/.test(request.route)) return answer;
        const ruleset = (await answer.json()) as object;
        return Response.json({
          ...ruleset,
          bypass_actors: [],
          current_user_can_bypass: "never",
        });
      },
    ],
    [
      "does not say that the ruleset was edited",
      5,
      () => async (request, serve) => {
        const answer = serve();
        if (!/rulesets\/70$/.test(request.route)) return answer;
        const ruleset = (await answer.json()) as object;
        return Response.json({
          ...ruleset,
          updated_at: "2023-11-14T22:13:20Z",
        });
      },
    ],
  ];
  for (const [name, at, hookOver] of broken)
    test(`fails the step "${names[at]}" when it ${name}`, async () => {
      const { repository, fake, run, trace, printed } = disposable();
      fake.hook = hookOver(repository);
      expect(await run()).toBe(1);
      expect(trace().held).toBe(false);
      expect(heldSteps(trace())).toEqual(
        names
          .slice(0, at + 1)
          .map((step, index): [string, boolean] => [step, index < at]),
      );
      expect(printed.join("\n")).toContain(`FAILED: ${names[at]}`);
      expect(fake.defects).toEqual([]);
    });

  test("the ruleset is restored even when the step that opened it fails", async () => {
    const { repository, fake, run, trace } = disposable();
    let opened = false;
    fake.hook = (request, serve) => {
      opened ||= request.method === "PUT";
      return opened && request.route.includes("rules/branches")
        ? Response.json({ message: "refused" }, { status: 422 })
        : serve();
    };
    expect(await run()).toBe(1);
    expect(trace().steps.at(-1)).toMatchObject({
      step: names[5],
      held: false,
    });
    expect(repository.rulesets[0]?.bypass_actors).toEqual([]);
  });

  test("a ruleset that could not be restored is named, with why and what to do", async () => {
    const { fake, run, trace, printed } = disposable();
    let edits = 0;
    fake.hook = (request, serve) => {
      if (request.method === "PUT") edits += 1;
      return edits === 2
        ? Response.json({ message: "no more edits" }, { status: 422 })
        : serve();
    };
    expect(await run()).toBe(1);
    expect(trace().steps.at(-1)?.found).toEqual({
      error: expect.stringMatching(
        /restoring rulesets\/70.*set it back by hand.*no more edits/s,
      ),
    });
    expect(printed.at(-2)).toContain("set it back by hand");
  });

  test("a rewrite GitHub does not answer is an error, not a rewrite it allowed", async () => {
    const { fake, run, trace } = disposable();
    fake.hook = (request, serve) =>
      request.method === "PATCH"
        ? Response.json({ message: "unavailable" }, { status: 503 })
        : serve();
    expect(await run()).toBe(1);
    expect(trace().steps.at(-1)?.found).toEqual({
      error: expect.stringContaining("sending PATCH git/refs/heads/registry"),
    });
  });

  test("a caller that does not administer the repository proves nothing", async () => {
    const { run, trace, repository } = disposable({ role: "write" });
    expect(await run()).toBe(1);
    expect(heldSteps(trace())).toEqual([["Protect the branch", false]]);
    expect(trace().steps[0]?.found).toEqual({
      error: expect.stringContaining("creating the ruleset"),
    });
    expect(repository.rulesets).toEqual([]);
  });
});

describe("what the recorder refuses", () => {
  const args = (name: string, ...rest: string[]) => [
    `${OWNER.login}/${name}`,
    ...rest,
  ];
  const refused: [string, string[], string][] = [
    ["no repository", ["--out", "trace.json"], TOKEN],
    ["a repository with no owner", [NAME, "--out", "trace.json"], TOKEN],
    ["no file to write", args(NAME), TOKEN],
    ["no token", args(NAME, "--out", "trace.json"), ""],
  ];
  for (const [name, given, token] of refused)
    test(`${name}: nothing is sent`, async () => {
      const { run, fake, files, printed } = disposable();
      expect(await run(given, token)).toBe(2);
      expect(printed.join("\n")).toContain("usage:");
      expect([fake.requests, [...files]]).toEqual([[], []]);
    });

  test("a repository whose name does not say it is disposable: nothing is sent", async () => {
    const { run, fake, files, printed } = disposable({ name: "registry" });
    expect(await run()).toBe(2);
    expect(printed.join("\n")).toContain("starts with jig-disposable-");
    expect([fake.requests, [...files]]).toEqual([[], []]);
  });

  test("the default branch, which needs no ruleset to outlive a deletion: nothing is changed", async () => {
    const { run, fake, files, printed } = disposable();
    expect(
      await run(args(NAME, "--out", "trace.json", "--branch", "main")),
    ).toBe(2);
    expect(printed.join("\n")).toContain("main is its default branch");
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET"]);
    expect([...files]).toEqual([]);
  });

  test("an unknown option is an error", async () => {
    const { run } = disposable();
    await expect(run(args(NAME, "--force"))).rejects.toThrow("usage:");
  });

  test("a repository the token may not see: nothing is changed", async () => {
    const { run, fake, files } = disposable({ role: "none" });
    expect(await run()).toBe(2);
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET"]);
    expect([...files]).toEqual([]);
  });
});

describe("the command run as a program", () => {
  const home = mkdtempSync(join(tmpdir(), "registry-trace-"));
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  test("with no token in its environment it prints its usage, exits 2 and writes nothing", () => {
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "record-registry-trace.ts"),
        ...[`${OWNER.login}/${NAME}`, "--out", join(home, "trace.json")],
      ],
      {
        env: {
          PATH: process.env.PATH ?? "",
          HOME: home,
          XDG_STATE_HOME: home,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(run, 2);
    expect(run.stdout.toString()).toContain("usage: GITHUB_TOKEN=");
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("what a trace leaves out", () => {
  test("the token, the owner and the repository's IDs are in no trace", async () => {
    const { repository, fake, run, files } = disposable();
    const { nodeId } = repository;
    fake.hook = (request, serve) =>
      request.method === "PATCH"
        ? Response.json(
            {
              message: `Example-Owner (${OWNER.id}) of ${nodeId} refused ${TOKEN}`,
              documentation_url: `https://example.invalid/${OWNER.login}`,
            },
            { status: 422 },
          )
        : serve();
    await run();
    const text = files.get("trace.json") ?? "";
    expect(text).toContain(
      "<owner> (<owner-id>) of <repository-node-id> refused <token>",
    );
    for (const secret of [OWNER.login, OWNER.id, repository.id, nodeId, TOKEN])
      expect(text.toLowerCase()).not.toContain(String(secret).toLowerCase());
    expect(text).not.toContain("example.invalid");
    expect(text).not.toContain("authorization");
  });

  test("a number or a word that only holds an ID is left as it is", () => {
    const text = traceText({ oid: "a42b", size: 420, id: 42, at: "r/42/x" }, [
      ["42", "<id>"],
    ]);
    expect(JSON.parse(text ?? "")).toEqual({
      oid: "a42b",
      size: 420,
      id: "<id>",
      at: "r/<id>/x",
    });
  });

  test("a trace that still names the owner in a field's name is not written", () => {
    expect(
      traceText({ "example-owner": true }, [["example-owner", "<owner>"]]),
    ).toBeNull();
  });
});
