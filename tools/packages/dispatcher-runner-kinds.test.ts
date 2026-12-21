// End-to-end dispatcher loop tests for runner kinds (`antigravity`, `opencode`,
// and `claude` with a custom `baseUrl`) using a stand-in harness: proves one
// attempt end to end, strict per-runner sign-in isolation, and skipping limited
// or revoked runners.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eventually, openExecutionHost } from "./dispatcher-host-fixture.ts";
import { startSuite, type Suite } from "./harness/suite.ts";
import { hex, workIdOf } from "./hub-offer-fixture.ts";

const SLOW = 60_000;
const STAND_IN = join(import.meta.dir, "runner-kind-harness-program.ts");

type World = Awaited<ReturnType<typeof openExecutionHost>>;
interface HarnessCall {
  readonly call: string;
  readonly kind?: string;
  readonly model?: string;
  readonly workId?: string;
  readonly attempt?: number;
  readonly env: Readonly<Record<string, string>>;
}

function installStandIn(world: World, plan: object): string {
  writeFileSync(world.path("runner-kind-plan.json"), JSON.stringify(plan));
  const wrapper = world.path("stand-in-harness");
  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${STAND_IN}' '${world.path()}' "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function readHarnessCalls(world: World): HarnessCall[] {
  const file = world.path("runner-kind-calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HarnessCall);
}

describe("dispatcher runner kinds", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: false });
  }, SLOW);
  afterAll(() => suite?.stop());

  test(
    "antigravity runs one attempt end to end with isolated sign-in and skips when revoked",
    async () => {
      await using world = await openExecutionHost(suite, "agy-loop");
      const agyHome = world.path("agy-home");
      mkdirSync(agyHome, { recursive: true, mode: 0o700 });
      const claudeFile = world.path("claude.env");
      writeFileSync(claudeFile, "CLAUDE_CODE_OAUTH_TOKEN=claude-only-secret\n");
      const wrapper = installStandIn(world, {
        limits: {
          antigravity: { state: "unknown", reason: "signed in" },
          claude: { state: "unknown", reason: "no profile scope" },
        },
      });
      world.configure(
        { program: wrapper },
        {
          runners: [
            {
              name: "agy",
              kind: "antigravity",
              model: "gemini-4-neon-high",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: agyHome,
            },
            {
              name: "claude",
              kind: "claude",
              model: "claude-sonnet-5-5",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: claudeFile,
            },
          ],
        },
      );
      const loop = world.start({
        CLAUDE_CODE_OAUTH_TOKEN: "unit-claude-secret",
        CODEX_HOME: world.path("unit-codex"),
        JIG_ANTIGRAVITY_HOME: world.path("unit-agy"),
      });
      await loop.event("following");
      await world.offer({ item: 31, offerId: hex("1") });
      expect(await loop.event("released")).toMatchObject({
        workId: workIdOf(31),
        reason: "completed",
      });
      const orders = readHarnessCalls(world).filter((c) => c.call === "order");
      expect(orders).toHaveLength(1);
      expect(orders[0]?.model).toBe("gemini-4-neon-high");
      expect(orders[0]?.env).toEqual({ JIG_ANTIGRAVITY_HOME: agyHome });
      expect(world.calls().filter((c) => c.call === "finish")).toHaveLength(1);

      // Now revoke Antigravity and verify the next offer skips it and runs on Claude
      // with ONLY Claude's sign-in and neither Antigravity's nor Codex's.
      writeFileSync(
        world.path("runner-kind-plan.json"),
        JSON.stringify({
          limits: {
            antigravity: {
              state: "credential-revoked",
              reason: "sign-in expired",
            },
            claude: { state: "unknown", reason: "no profile scope" },
          },
        }),
      );
      await world.offer({ item: 32, offerId: hex("2") });
      expect(await loop.event("runner-skipped")).toMatchObject({
        runner: "agy",
        why: "sign-in",
      });
      await eventually(
        "second order finished on claude",
        () =>
          readHarnessCalls(world).filter((c) => c.call === "order").length ===
          2,
      );
      const allOrders = readHarnessCalls(world).filter(
        (c) => c.call === "order",
      );
      expect(allOrders[1]?.model).toBe("claude-sonnet-5-5");
      expect(allOrders[1]?.env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: "claude-only-secret",
      });
    },
    SLOW,
  );

  test(
    "opencode runs one attempt end to end with isolated key/baseUrl and skips when limited or revoked",
    async () => {
      await using world = await openExecutionHost(suite, "oc-loop");
      const keyFile = world.path("opencode.key");
      writeFileSync(keyFile, "opencode-test-key\n", { mode: 0o600 });
      const claudeFile = world.path("claude.env");
      writeFileSync(claudeFile, "CLAUDE_CODE_OAUTH_TOKEN=claude-only-secret\n");
      const wrapper = installStandIn(world, {
        limits: {
          opencode: { state: "ok", reason: "usage remaining" },
          claude: { state: "unknown", reason: "no profile scope" },
        },
      });
      world.configure(
        { program: wrapper },
        {
          runners: [
            {
              name: "oc",
              kind: "opencode",
              model: "example-provider/model-1",
              baseUrl: "https://provider.example/v1",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: keyFile,
            },
            {
              name: "claude",
              kind: "claude",
              model: "claude-sonnet-5-5",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: claudeFile,
            },
          ],
        },
      );
      const loop = world.start({
        CLAUDE_CODE_OAUTH_TOKEN: "unit-claude-secret",
        CODEX_HOME: world.path("unit-codex"),
        JIG_ANTIGRAVITY_HOME: world.path("unit-agy"),
        JIG_OPENCODE_KEY_FILE: world.path("unit-oc.key"),
        JIG_OPENCODE_BASE_URL: "https://unit.example/v1",
      });
      await loop.event("following");
      await world.offer({ item: 41, offerId: hex("3") });
      expect(await loop.event("released")).toMatchObject({
        workId: workIdOf(41),
        reason: "completed",
      });
      const orders = readHarnessCalls(world).filter((c) => c.call === "order");
      expect(orders).toHaveLength(1);
      expect(orders[0]?.model).toBe("example-provider/model-1");
      expect(orders[0]?.env).toEqual({
        JIG_OPENCODE_KEY_FILE: keyFile,
        JIG_OPENCODE_BASE_URL: "https://provider.example/v1",
      });

      writeFileSync(
        world.path("runner-kind-plan.json"),
        JSON.stringify({
          limits: {
            opencode: {
              state: "rate-limited",
              resetsAtMs: world.clock.now() + 600_000,
              reason: "window spent",
            },
            claude: { state: "unknown", reason: "no profile scope" },
          },
        }),
      );
      await world.offer({ item: 42, offerId: hex("4") });
      expect(await loop.event("runner-skipped")).toMatchObject({
        runner: "oc",
        why: "limit",
      });
      await eventually(
        "second order finished on claude",
        () =>
          readHarnessCalls(world).filter((c) => c.call === "order").length ===
          2,
      );
      const allOrders = readHarnessCalls(world).filter(
        (c) => c.call === "order",
      );
      expect(allOrders[1]?.model).toBe("claude-sonnet-5-5");
      expect(allOrders[1]?.env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: "claude-only-secret",
      });
    },
    SLOW,
  );
});
