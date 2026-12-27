// End-to-end dispatcher loop tests for runner kinds (`antigravity`, `opencode`,
// and `claude` with a custom `baseUrl`) using a stand-in harness: proves one
// attempt end to end, strict per-runner sign-in isolation, and skipping limited
// or revoked runners.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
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

function currentToolHolds(world: World) {
  const { hub } = world.hub;
  const [host] = hub.enrollments();
  if (!host) return undefined;
  const { sample } = hub.hostCapacityFacts(host.hostId, world.clock.now());
  return sample?.boot === host.boot ? sample.report.runnerToolHolds : undefined;
}

describe("dispatcher runner kinds", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite({ managed: false });
  }, SLOW);
  afterAll(() => suite?.stop());

  test(
    "a tool that cannot start leaves the pickup try for another runner",
    async () => {
      await using world = await openExecutionHost(suite, "tool-unavailable");
      const wrapper = installStandIn(world, {
        refusals: {
          "gpt-5.3-codex": {
            code: "dependency-unavailable",
            reason: "Codex could not be started",
            toolUnavailable: true,
          },
        },
      });
      world.configure(
        { program: wrapper },
        {
          runners: [
            {
              name: "primary",
              kind: "codex",
              model: "gpt-5.3-codex",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
            },
            {
              name: "backup",
              kind: "codex",
              model: "gpt-5.4",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
            },
          ],
        },
      );
      const loop = world.start();
      await loop.event("following");
      await world.offer({ item: 26, offerId: hex("1"), remaining: 1 });
      expect(await loop.event("released")).toMatchObject({
        workId: workIdOf(26),
        reason: "runner-tool-unavailable",
      });
      expect(await loop.event("runner-skipped")).toMatchObject({
        runner: "primary",
        why: "tool",
        reason: "Codex could not be started",
      });
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      const pickup = db
        .query<{ remaining: number; evaluation: number }, [string]>(
          "SELECT remaining,evaluation FROM work_order WHERE p='work' AND work_id=?",
        )
        .get(workIdOf(26));
      assert(pickup);
      expect(pickup.remaining).toBe(1);
      loop.child.kill("SIGTERM");
      await loop.ended(0);
      const restarted = world.start();
      await restarted.event("following");
      await eventually("the released pickup's tool hold survives restart", () =>
        currentToolHolds(world)?.find(
          ({ scope, name }) => scope === "selected" && name === "primary",
        ),
      );
      await world.offer({
        item: 26,
        offerId: hex("2"),
        evaluation: pickup.evaluation + 1,
      });
      await eventually("the backup takes the same issue", () =>
        readHarnessCalls(world).find(
          ({ call, model }) => call === "order" && model === "gpt-5.4",
        ),
      );
      expect(
        readHarnessCalls(world)
          .filter(({ call }) => call === "order")
          .map(({ model }) => model),
      ).toEqual(["gpt-5.3-codex", "gpt-5.4"]);
      await eventually("the backup finishes the pickup", () =>
        world.calls().find(({ call }) => call === "finish"),
      );
      writeFileSync(
        world.path("runner-kind-plan.json"),
        JSON.stringify({
          refusals: {
            "gpt-5.4": {
              code: "dependency-unavailable",
              reason: "The agent exited with code 1",
            },
          },
        }),
      );
      await world.offer({ item: 27, offerId: hex("3"), remaining: 1 });
      await eventually(
        "a failure after launch still consumes the try",
        () =>
          db
            .query<{ terminal: string }, [string]>(
              "SELECT terminal FROM attempt WHERE p='work' AND work_id=?",
            )
            .get(workIdOf(27))?.terminal === "released:completed",
      );
      expect(
        db
          .query<{ remaining: number }, [string]>(
            "SELECT remaining FROM work_order WHERE p='work' AND work_id=?",
          )
          .get(workIdOf(27))?.remaining,
      ).toBe(0);
    },
    SLOW,
  );

  test(
    "a pre-claim installation tool failure reports the broken tool on Health",
    async () => {
      await using world = await openExecutionHost(suite, "installation-tool");
      world.configure({
        program: installStandIn(world, { installationTool: "opencode" }),
      });
      const loop = world.start();
      await loop.event("following");
      await world.offer({ item: 28, offerId: hex("4"), remaining: 1 });
      await eventually("the missing tool is visible in the host sample", () =>
        currentToolHolds(world)?.find(
          ({ scope, name }) => scope === "installation" && name === "opencode",
        ),
      );
      expect(world.slots()).toEqual([]);
      expect(
        readHarnessCalls(world).filter(({ call }) => call === "order"),
      ).toEqual([]);
    },
    SLOW,
  );

  test(
    "restart gives back a launched pickup without a saved refusal as host-shutdown",
    async () => {
      await using world = await openExecutionHost(suite, "no-refusal");
      world.configure({ program: installStandIn(world, {}) });
      const loop = world.start();
      await loop.event("following");
      const busy = world.path("exit-busy");
      writeFileSync(busy, "");
      await world.offer();
      await eventually("the worker's exit waits to be recorded", () =>
        world.calls().find(({ call }) => call === "exit-waiting"),
      );
      loop.child.kill("SIGKILL");
      await loop.child.exited;
      expect(world.slots()).toMatchObject([{ phase: "launched" }]);
      rmSync(busy);
      const next = world.start();
      expect(await next.event("released")).toMatchObject({
        reason: "host-shutdown",
      });
    },
    SLOW,
  );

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

  test(
    "a refused pickup keeps its try and the provider stays skipped across a restart",
    async () => {
      await using world = await openExecutionHost(suite, "claude-baseurl-loop");
      const providerKey = world.path("provider.key");
      writeFileSync(providerKey, "provider-only-secret\n", { mode: 0o600 });
      const claudeFile = world.path("claude.env");
      writeFileSync(claudeFile, "CLAUDE_CODE_OAUTH_TOKEN=claude-only-secret\n");
      const wrapper = installStandIn(world, {
        limits: {
          claude: { state: "unknown", reason: "no subscription scope" },
        },
      });
      world.configure(
        { program: wrapper },
        {
          runners: [
            {
              name: "provider",
              kind: "claude",
              model: "vendor/model-v1",
              baseUrl: "https://provider.example/anthropic",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: providerKey,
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
        ANTHROPIC_AUTH_TOKEN: "unit-provider-secret",
        ANTHROPIC_BASE_URL: "https://unit-endpoint.example/anthropic",
        ANTHROPIC_API_KEY: "unit-api-key",
        CODEX_HOME: world.path("unit-codex"),
      });
      await loop.event("following");
      await world.offer({ item: 51, offerId: hex("5") });
      expect(await loop.event("released")).toMatchObject({
        workId: workIdOf(51),
        reason: "completed",
      });
      const orders = readHarnessCalls(world).filter((c) => c.call === "order");
      expect(orders).toHaveLength(1);
      expect(orders[0]?.model).toBe("vendor/model-v1");
      expect(orders[0]?.env).toEqual({
        ANTHROPIC_AUTH_TOKEN: "provider-only-secret",
        ANTHROPIC_BASE_URL: "https://provider.example/anthropic",
        ANTHROPIC_API_KEY: "",
      });

      const resetsAtMs = world.clock.now() + 13 * 86_400_000;
      const until =
        Temporal.Instant.fromEpochMilliseconds(resetsAtMs).toString();
      writeFileSync(
        world.path("runner-kind-plan.json"),
        JSON.stringify({
          limits: {
            claude: { state: "unknown", reason: "no subscription scope" },
          },
          refusals: {
            "vendor/model-v1": {
              code: "budget-exhausted",
              retryMs: 86_400_000,
              resetsAtMs,
              reason: "provider rate limit",
            },
          },
        }),
      );
      const busy = world.path("exit-busy");
      writeFileSync(busy, "");
      await world.offer({ item: 52, offerId: hex("6"), remaining: 1 });
      expect(await loop.event("runner-skipped")).toMatchObject({
        runner: "provider",
        why: "limit",
        until,
      });
      await eventually("the refused worker's exit waits to be recorded", () =>
        world.calls().find(({ call }) => call === "exit-waiting"),
      );
      loop.child.kill("SIGKILL");
      await loop.child.exited;
      expect(world.slots()).toMatchObject([{ phase: "launched" }]);
      rmSync(busy);
      const next = world.start();
      expect(await next.event("released")).toMatchObject({
        workId: workIdOf(52),
        reason: "runner-budget-exhausted",
      });
      await next.event("following");
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      const pickup = db
        .query<{ remaining: number; evaluation: number }, [string]>(
          "SELECT remaining,evaluation FROM work_order WHERE p='work' AND work_id=?",
        )
        .get(workIdOf(52));
      assert(pickup);
      expect(pickup.remaining).toBe(1);
      expect(await next.event("runner-skipped")).toMatchObject({
        runner: "provider",
        why: "limit",
        until,
      });
      await world.offer({
        item: 52,
        offerId: hex("7"),
        evaluation: pickup.evaluation + 1,
      });
      await eventually(
        "third order finished on standard claude",
        () =>
          readHarnessCalls(world).filter((c) => c.call === "order").length ===
          3,
      );
      const allOrders = readHarnessCalls(world).filter(
        (c) => c.call === "order",
      );
      expect(allOrders[2]).toMatchObject({
        workId: workIdOf(52),
        attempt: 2,
        model: "claude-sonnet-5-5",
      });
      expect(allOrders[2]?.env).toEqual({
        CLAUDE_CODE_OAUTH_TOKEN: "claude-only-secret",
      });
    },
    SLOW,
  );

  test(
    "a saved refusal restores the provider's limit when the dispatcher stops before session end",
    async () => {
      await using world = await openExecutionHost(suite, "saved-refusal-end");
      const providerKey = world.path("provider.key");
      writeFileSync(providerKey, "provider-only-secret\n", { mode: 0o600 });
      const claudeFile = world.path("claude.env");
      writeFileSync(claudeFile, "CLAUDE_CODE_OAUTH_TOKEN=claude-only-secret\n");
      const wrapper = installStandIn(world, {
        limits: {
          claude: { state: "unknown", reason: "no subscription scope" },
        },
      });
      world.configure(
        { program: wrapper },
        {
          runners: [
            {
              name: "provider",
              kind: "claude",
              model: "vendor/model-v1",
              baseUrl: "https://provider.example/anthropic",
              procedure: "do-item",
              minutes: 15,
              slots: 1,
              signIn: providerKey,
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
        ANTHROPIC_AUTH_TOKEN: "unit-provider-secret",
        ANTHROPIC_BASE_URL: "https://unit-endpoint.example/anthropic",
        ANTHROPIC_API_KEY: "unit-api-key",
        CODEX_HOME: world.path("unit-codex"),
      });
      await loop.event("following");

      const resetsAtMs = world.clock.now() + 13 * 86_400_000;
      const until =
        Temporal.Instant.fromEpochMilliseconds(resetsAtMs).toString();
      writeFileSync(
        world.path("runner-kind-plan.json"),
        JSON.stringify({
          limits: {
            claude: { state: "unknown", reason: "no subscription scope" },
          },
          refusals: {
            "vendor/model-v1": {
              code: "budget-exhausted",
              retryMs: 86_400_000,
              resetsAtMs,
              reason: "provider rate limit",
            },
          },
          endBusy: "end-busy",
        }),
      );
      const busy = world.path("end-busy");
      writeFileSync(busy, "");
      await world.offer({ item: 62, offerId: hex("8"), remaining: 1 });
      await eventually("the refused worker's session waits to end", () =>
        readHarnessCalls(world).find(({ call }) => call === "end-waiting"),
      );
      loop.child.kill("SIGKILL");
      await loop.child.exited;
      expect(world.slots()).toMatchObject([
        {
          phase: "launched",
          refused: {
            code: "budget-exhausted",
            runner: "provider",
            account: {
              untilMs: resetsAtMs,
              revision: 0,
              key: expect.any(String),
            },
          },
        },
      ]);
      rmSync(busy);
      const next = world.start();
      expect(await next.event("released")).toMatchObject({
        workId: workIdOf(62),
        reason: "runner-budget-exhausted",
      });
      await next.event("following");
      expect(await next.event("runner-skipped")).toMatchObject({
        runner: "provider",
        why: "limit",
        until,
      });
      using db = new Database(world.hub.config.databasePath, {
        readonly: true,
      });
      const pickup = db
        .query<{ remaining: number; evaluation: number }, [string]>(
          "SELECT remaining,evaluation FROM work_order WHERE p='work' AND work_id=?",
        )
        .get(workIdOf(62));
      assert(pickup);
      expect(pickup.remaining).toBe(1);
      await world.offer({
        item: 62,
        offerId: hex("9"),
        evaluation: pickup.evaluation + 1,
      });
      await eventually(
        "second order finished on standard claude",
        () =>
          readHarnessCalls(world).filter((c) => c.call === "order").length ===
          2,
      );
      const orders = readHarnessCalls(world).filter((c) => c.call === "order");
      expect(orders[1]).toMatchObject({
        workId: workIdOf(62),
        attempt: 2,
        model: "claude-sonnet-5-5",
      });
    },
    SLOW,
  );
});
