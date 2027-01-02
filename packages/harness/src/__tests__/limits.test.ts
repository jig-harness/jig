import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withLedgerPath } from "../../../../plugin/shared/outbound/ledger.ts";
import { digestOf } from "../digest.ts";
import type { Installed } from "../installed.ts";
import { limitsLine } from "../limits-command.ts";
import { now } from "../time.ts";
import recorded from "./fixtures/claude-usage.json";

const token = "synthetic-claude-sign-in";
const installed = { record: { tools: [] } } as unknown as Installed;

test.skipIf(process.platform !== "linux").each([
  [
    "login wrote only the unified file",
    "antigravity-oauth-token-unified",
    0o600,
    " (ENOENT)",
  ],
  [
    "the expected file is not private",
    "antigravity-oauth-token",
    0o644,
    " must be a private file",
  ],
] as const)(
  "Antigravity limits names the expected sign-in file when %s",
  async (_case, file, mode, detail) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "jig-agy-limits-")));
    try {
      const profile = join(dir, "profile");
      const tokenDir = join(profile, ".gemini", "antigravity-cli");
      const pluginRoot = join(dir, "plugin");
      const program = join(dir, "agy");
      const signIn = "synthetic-antigravity-sign-in";
      const script = "#!/bin/sh\nexit 1\n";
      mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      mkdirSync(pluginRoot);
      const signInPath = join(tokenDir, file);
      writeFileSync(signInPath, signIn, { mode: 0o600 });
      chmodSync(signInPath, mode);
      writeFileSync(program, script, { mode: 0o700 });
      const agy = {
        record: {
          forges: [],
          plugin: { path: pluginRoot, digest: digestOf("") },
          tools: [
            {
              id: "antigravity",
              program,
              pluginRoot,
              programDigest: digestOf(script),
            },
          ],
        },
        manifest: {
          parts: { plugin: { tools: ["antigravity"], tree: digestOf("") } },
        },
      } as unknown as Installed;
      const line = await limitsLine("antigravity", agy, {
        JIG_ANTIGRAVITY_HOME: profile,
      });
      expect(JSON.parse(line)).toMatchObject({
        state: "credential-revoked",
        reason: expect.stringContaining(
          `JIG_ANTIGRAVITY_HOME/.gemini/antigravity-cli/antigravity-oauth-token${detail}`,
        ),
      });
      expect(line).not.toContain(signIn);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

function lookup(
  fetchImpl: typeof fetch,
  env: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: token },
): Promise<string> {
  return limitsLine("claude", installed, env, fetchImpl);
}

test("Claude limits reuses the recorded subscription windows without running a model", async () => {
  const started = now();
  const short = started + 3_600_000;
  const weekly = started + 345_600_000;
  const fetchImpl = Object.assign(
    async (...[url, init]: Parameters<typeof fetch>) => {
      expect(url).toBe("https://api.anthropic.com/api/oauth/usage");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("manual");
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${token}`,
      );
      requests += 1;
      return Response.json({
        five_hour: {
          ...recorded.five_hour,
          resets_at: new Date(short).toISOString(),
        },
        seven_day: {
          ...recorded.seven_day,
          resets_at: new Date(weekly).toISOString(),
        },
        extra_usage: { ignored: token },
      });
    },
    { preconnect: fetch.preconnect },
  ) satisfies typeof fetch;
  let requests = 0;
  const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
  try {
    await withLedgerPath(join(dir, "budget.sqlite"), async () => {
      const [first, concurrent] = await Promise.all([
        lookup(fetchImpl),
        lookup(fetchImpl),
      ]);
      expect(concurrent).toBe(first);
      expect(JSON.parse(first)).toMatchObject({
        schema: "jig-runner-limits/v1",
        state: "ok",
        resetsAtMs: null,
        windows: [
          {
            name: "short",
            usedPercent: 18.5,
            resetsAtMs: short,
            durationMs: 18_000_000,
          },
          {
            name: "weekly",
            usedPercent: 61,
            resetsAtMs: weekly,
            durationMs: 604_800_000,
          },
        ],
      });
      expect(await lookup(fetchImpl)).toBe(first);
      expect(requests).toBe(1);
      expect(first).not.toContain(token);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["a refused credential", 403, token, "not-permitted"],
  ["an unreadable answer", 200, token, undefined],
])(
  "Claude limits is unknown on %s and omits the sign-in",
  async (_label, status, body, cause) => {
    let requests = 0;
    const fetchImpl = Object.assign(
      async () => {
        requests += 1;
        return new Response(body, { status });
      },
      { preconnect: fetch.preconnect },
    ) satisfies typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
    try {
      const line = await withLedgerPath(join(dir, "budget.sqlite"), () =>
        lookup(fetchImpl),
      );
      expect(requests).toBe(1);
      expect(JSON.parse(line)).toMatchObject({
        state: "unknown",
        resetsAtMs: null,
        windows: [],
      });
      expect(JSON.parse(line).cause).toBe(cause);
      expect(line).not.toContain(token);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Claude limits waits until both spent windows have reset", async () => {
  const started = now();
  const short = started + 3_600_000;
  const weekly = started + 345_600_000;
  const fetchImpl = Object.assign(
    async () =>
      Response.json({
        five_hour: {
          utilization: 100,
          resets_at: new Date(short).toISOString(),
        },
        seven_day: {
          utilization: 100,
          resets_at: new Date(weekly).toISOString(),
        },
      }),
    { preconnect: fetch.preconnect },
  ) satisfies typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
  try {
    const line = await withLedgerPath(join(dir, "budget.sqlite"), () =>
      lookup(fetchImpl),
    );
    expect(JSON.parse(line)).toMatchObject({
      state: "rate-limited",
      resetsAtMs: weekly,
      windows: [
        { name: "short", usedPercent: 100, resetsAtMs: short },
        { name: "weekly", usedPercent: 100, resetsAtMs: weekly },
      ],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["spent", 100, "rate-limited"],
  ["unspent", 61, "ok"],
])(
  "Claude limits reads a %s weekly window beside an idle one without a reset",
  async (_label, utilization, state) => {
    const weekly = now() + 345_600_000;
    const fetchImpl = Object.assign(
      async () =>
        Response.json({
          five_hour: { utilization: 0, resets_at: null },
          seven_day: { utilization, resets_at: new Date(weekly).toISOString() },
        }),
      { preconnect: fetch.preconnect },
    ) satisfies typeof fetch;
    const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
    try {
      const line = await withLedgerPath(join(dir, "budget.sqlite"), () =>
        lookup(fetchImpl),
      );
      expect(JSON.parse(line)).toMatchObject({
        state,
        idleWindows: [{ name: "short", usedPercent: 0 }],
        windows: [
          { name: "weekly", usedPercent: utilization, resetsAtMs: weekly },
        ],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("Claude limits is unknown when a spent window names no reset", async () => {
  const weekly = now() + 345_600_000;
  const fetchImpl = Object.assign(
    async () =>
      Response.json({
        five_hour: { utilization: 100, resets_at: null },
        seven_day: {
          utilization: 61,
          resets_at: new Date(weekly).toISOString(),
        },
      }),
    { preconnect: fetch.preconnect },
  ) satisfies typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
  try {
    const line = await withLedgerPath(join(dir, "budget.sqlite"), () =>
      lookup(fetchImpl),
    );
    expect(JSON.parse(line)).toMatchObject({ state: "unknown", windows: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Claude limits honors a hold on the usage endpoint without holding the runner", async () => {
  let requests = 0;
  const fetchImpl = Object.assign(
    async () => {
      requests += 1;
      return new Response(token, {
        status: 429,
        headers: { "Retry-After": "120" },
      });
    },
    { preconnect: fetch.preconnect },
  ) satisfies typeof fetch;
  const dir = mkdtempSync(join(tmpdir(), "jig-limits-"));
  try {
    await withLedgerPath(join(dir, "budget.sqlite"), async () => {
      expect(JSON.parse(await lookup(fetchImpl))).toMatchObject({
        state: "unknown",
        windows: [],
      });
      rmSync(join(dir, "claude-usage"), { recursive: true, force: true });
      expect(JSON.parse(await lookup(fetchImpl))).toMatchObject({
        state: "unknown",
        windows: [],
      });
      expect(requests).toBe(1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
