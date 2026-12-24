import { describe, expect, test } from "bun:test";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../skill-argv.ts";
import {
  greet,
  startWay,
} from "../../../../packages/harness/src/skills/orchestrate/start-way.ts";
import { enrollmentScratch, openHub } from "../../hub-enrollment-fixture.ts";
import { browser, issue, terms, tokens } from "../../hub-viewer-requests.ts";

const REPO = "example-org/example-repo";
const UNNAMED =
  "the Hub does not name this repository to the token, and the token may not see every repository the Hub manages";

function hello(payload: Record<string, unknown>) {
  return {
    kind: "viewer.hello",
    v: 1,
    id: "h1",
    replyTo: "r1",
    payload: { instanceId: "hub-1", principalKind: "human", ...payload },
  };
}

function run(args: string[], env: Record<string, string | undefined>) {
  const result = Bun.spawnSync(
    [process.execPath, ...scriptArgv("orchestrate", "start-way"), ...args],
    { env: { ...process.env, JIG_HUB_URL: undefined, ...env } },
  );
  return {
    result,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

describe("how agreed work starts", () => {
  test("a configured way: the Hub that names the repository starts it", () => {
    expect(
      startWay(
        REPO,
        hello({
          repositories: ["Example-Org/Example-Repo"],
          githubPickupLabel: "jig:hub-pickup",
        }),
        "factory-bot",
      ),
    ).toEqual({ way: "hub" });
    expect(startWay(REPO, hello({ repositories: [REPO] }), undefined)).toEqual({
      way: "hub",
    });
  });

  test("a configured way: without a Hub, the dispatch identity starts it", () => {
    expect(startWay(REPO, undefined, "factory-bot")).toEqual({
      way: "dispatcher",
      identity: "factory-bot",
    });
  });

  test("a missing way: no Hub is set up and no identity is configured", () => {
    expect(startWay(REPO, undefined, undefined)).toEqual({ way: "none" });
    expect(startWay(REPO, undefined, "  ")).toEqual({ way: "none" });
  });

  test("an unclear way: a Hub that does not name the repository may still manage it", () => {
    for (const repositories of [[], ["example-org/other"]])
      for (const identity of ["factory-bot", undefined])
        expect(startWay(REPO, hello({ repositories }), identity)).toEqual({
          way: "unclear",
          reason: UNNAMED,
        });
  });

  test("an unclear way: what the Hub answered does not settle it", () => {
    const unclear = (reply: unknown) => startWay(REPO, reply, "factory-bot");
    expect(unclear(hello({}))).toEqual({
      way: "unclear",
      reason: "the Hub does not say which repositories the token may see",
    });
    expect(
      unclear({
        kind: "error",
        v: 1,
        id: "e1",
        payload: { code: "unauthorized", reason: "no token" },
      }),
    ).toEqual({
      way: "unclear",
      reason: "the Hub answered the greeting with an error (unauthorized)",
    });
    expect(unclear([])).toEqual({
      way: "unclear",
      reason: "the Hub's answer is not a greeting",
    });
  });

  test("runs as the skill's script and asks no Hub without JIG_HUB_URL", () => {
    const dispatcher = run(["--repo", REPO, "--identity", "factory-bot"], {});
    expectSpawnExit(dispatcher.result, 0);
    expect(JSON.parse(dispatcher.stdout)).toEqual({
      way: "dispatcher",
      identity: "factory-bot",
    });

    const none = run(["--repo", REPO], { JIG_HUB_URL: "" });
    expectSpawnExit(none.result, 0);
    expect(JSON.parse(none.stdout)).toEqual({ way: "none" });
  });

  test("a Hub that cannot be greeted leaves the way unclear", () => {
    const unusable = run(["--repo", REPO, "--identity", "factory-bot"], {
      JIG_HUB_URL: "http://hub.example.invalid/",
    });
    expectSpawnExit(unusable.result, 0);
    expect(JSON.parse(unusable.stdout)).toEqual({
      way: "unclear",
      reason: "the Hub answered the greeting with an error (invalid-request)",
    });
  });

  test("refuses a missing or malformed repository as usage", () => {
    for (const args of [[], ["--repo", "no-slash"], ["--identity", "x"]]) {
      const refused = run(args, {});
      expectSpawnExit(refused.result, 2);
      expect(refused.stderr).toContain("usage:");
    }
  });

  test("a real Hub's greeting to a CLI token names the repositories it may see", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openHub(scratch, "hub", {
      githubPickupLabel: "jig:pickup",
    });
    await hub.admin.allowViewer({
      ...terms,
      repositories: ["sample/widgets", "sample/other"],
    });
    const issued = await tokens(
      hub,
      await browser(hub),
      "issue",
      issue("cli", { repositories: ["sample/widgets"] }),
    );
    expect(issued.status).toBe(200);
    const env = {
      JIG_HUB_URL: `${hub.listeners.feed?.origin}/`,
      JIG_HUB_TOKEN: issued.payload.token,
    };
    expect(startWay("Sample/Widgets", await greet(env), "factory-bot")).toEqual(
      { way: "hub" },
    );
    // The person may see this one too, but the token was issued without it.
    expect(startWay("sample/other", await greet(env), "factory-bot")).toEqual({
      way: "unclear",
      reason: UNNAMED,
    });
  });
});
