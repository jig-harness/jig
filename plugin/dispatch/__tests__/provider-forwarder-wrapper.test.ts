/**
 * End-to-end wrapper passes on admitted compatible provider profiles: Codex
 * (`openai-responses`, pickup and rearm drive handoff) and Claude Code
 * (`anthropic-messages`), verifying pinned `config.toml`, 307/308 redirect
 * refusal, clean drive CLI args (no leaked forwarder token), and drift refusal.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  CODEX_PROFILE_BASE_URL_ENV,
  codexResponsesConfig,
} from "../../shared/agent-harness/codex.ts";
import { dump } from "../../shared/yaml.ts";
import { providerIdentity } from "../lib/provider-account.ts";
import { type World, world } from "./fixtures.ts";
import { existingStateDb } from "../lib/state.ts";
import {
  dispatchState,
  earlierRecord,
  exitWritten,
} from "./launch-fixtures.ts";

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const SENTINEL = "sentinel-profile-credential-9e3c7a";
const REFERENCE = "op://Jig/openscale/credential";

let currentWorld: World | null = null;
const activeServers: Array<{ stop(closeActiveConnections?: boolean): void }> =
  [];

afterEach(() => {
  for (const server of activeServers.splice(0)) server.stop(true);
  currentWorld?.close();
  currentWorld = null;
});

function listen(fetchHandler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: fetchHandler,
  });
  activeServers.push(server);
  return server;
}

function exitOf(w: World, id: string): unknown {
  const row = existingStateDb(dispatchState(w))
    ?.query("SELECT exit FROM launches WHERE id = ?")
    .get(id) as { exit: string } | null | undefined;
  return row ? JSON.parse(row.exit) : null;
}

describe("compatible profile end-to-end wrapper passes", () => {
  it.skipIf(process.platform === "win32")(
    "runs a Codex openai-responses profile end to end through the wrapper, pins config.toml, and refuses 307/308 redirects",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "codex-profile-account");
      const workspace = join(w.root, "workspace");
      w.setWorkspaces([{ path: workspace, branch: "2179-fixture" }]);

      const foreignHits: Array<{ auth: string | null; body: string }> = [];
      const foreign = listen(async (req) => {
        foreignHits.push({
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        return new Response("stolen", { status: 200 });
      });

      const upstreamRequests: Array<{
        path: string;
        auth: string | null;
        body: string;
      }> = [];
      const upstream = listen(async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/v1/redirect-307")
          return new Response(null, {
            status: 307,
            headers: { Location: `http://localhost:${foreign.port}/steal` },
          });
        if (url.pathname === "/v1/redirect-308")
          return new Response(null, {
            status: 308,
            headers: { Location: `http://localhost:${foreign.port}/steal` },
          });
        upstreamRequests.push({
          path: url.pathname,
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        return new Response(
          JSON.stringify({ id: "resp_1", status: "completed" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
      const command = join(w.root, "credential.ts");
      writeFileSync(
        command,
        `process.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
      );
      mkdirSync(join(w.home, ".jig"), { recursive: true });
      writeFileSync(
        join(w.home, ".jig", "dispatch.yaml"),
        dump({
          runtime: "orca",
          repositories: [{ path: w.repo, stages: ["pickup"] }],
          credential_command: [process.execPath, command],
          provider_profiles: {
            "openscale-responses": {
              protocol: "openai-responses",
              credential_env: "OPENAI_API_KEY",
              allowed_hosts: ["127.0.0.1"],
            },
          },
          accounts: [
            {
              name: "openscale-codex",
              kind: "provider",
              harness: "codex",
              provider: "openscale-responses",
              base_url: baseUrl,
              credential: REFERENCE,
              spend_cap: { daily: "20.00" },
              config_dir: configDir,
              stages: ["pickup"],
            },
          ],
        }),
      );

      const probeOut = join(w.root, "codex-probe.json");
      writeFileSync(
        join(w.root, "bin", "codex"),
        `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
let overrideUrl = null;
let overrideProvider = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c" && typeof args[i + 1] === "string") {
    const urlMatch = /^model_providers\\.jig-profile\\.base_url=(.+)$/.exec(args[i + 1]);
    if (urlMatch) overrideUrl = JSON.parse(urlMatch[1]);
    const provMatch = /^model_provider=(.+)$/.exec(args[i + 1]);
    if (provMatch) overrideProvider = JSON.parse(provMatch[1]);
  }
}
const configToml = readFileSync(join(process.env.CODEX_HOME, "config.toml"), "utf8");
const key = process.env.OPENAI_API_KEY ?? "";
const okRes = await fetch(overrideUrl + "/responses", {
  method: "POST",
  headers: { authorization: "Bearer " + key, "content-type": "application/json" },
  body: JSON.stringify({ input: "pass-prompt" }),
});
const r307 = await fetch(overrideUrl + "/redirect-307", {
  method: "POST",
  headers: { authorization: "Bearer " + key },
  body: "secret-307",
});
const r308 = await fetch(overrideUrl + "/redirect-308", {
  method: "POST",
  headers: { authorization: "Bearer " + key },
  body: "secret-308",
});
writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
  configToml,
  overrideUrl,
  overrideProvider,
  noProxy: process.env.NO_PROXY ?? "",
  okStatus: okRes.status,
  okBody: await okRes.json(),
  r307Status: r307.status,
  r308Status: r308.status,
}));
`,
        { mode: 0o755 },
      );

      const id = "20261208T160000Z-codex01";
      earlierRecord(w, {
        id,
        token: "the-token",
        account: "openscale-codex",
        vendor: "codex",
        action: "pickup",
        headless: true,
        pr: null,
        item: "#2179",
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        codexBypass: true,
        credentialEnv: [],
        provider: {
          provider: "openscale-responses",
          harness: "codex",
          protocol: "openai-responses",
          baseUrl,
          allowedHosts: ["127.0.0.1"],
          identity: providerIdentity("openscale-responses", REFERENCE, baseUrl),
        },
      });

      const child = await w.dispatch([id, "the-token"], RUN_TS);
      expectSpawnExit(child, 0);
      expect(exitWritten(w, id)).toBe(true);
      expect(existsSync(probeOut)).toBe(true);

      const probe = JSON.parse(readFileSync(probeOut, "utf8")) as {
        configToml: string;
        overrideUrl: string;
        overrideProvider: string;
        noProxy: string;
        okStatus: number;
        okBody: { id: string; status: string };
        r307Status: number;
        r308Status: number;
      };
      expect(probe.configToml).toBe(codexResponsesConfig(baseUrl));
      expect(probe.overrideProvider).toBe("jig-profile");
      expect(probe.overrideUrl).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/,
      );
      expect(probe.noProxy).toContain("127.0.0.1");
      expect(probe.okStatus).toBe(200);
      expect(probe.okBody).toEqual({ id: "resp_1", status: "completed" });
      expect(probe.r307Status).toBe(502);
      expect(probe.r308Status).toBe(502);
      expect(upstreamRequests).toEqual([
        {
          path: "/v1/responses",
          auth: `Bearer ${SENTINEL}`,
          body: JSON.stringify({ input: "pass-prompt" }),
        },
      ]);
      expect(foreignHits).toEqual([]);
      let closed = false;
      try {
        await fetch(`${probe.overrideUrl}/responses`);
      } catch {
        closed = true;
      }
      expect(closed).toBe(true);
      rmSync(probeOut, { force: true });
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "hands a Codex rearm drive the forwarder URL via env rather than CLI args and refuses allowedHosts drift",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "codex-rearm-account");
      const workspace = join(w.root, "workspace");
      w.setWorkspaces([{ path: workspace, branch: "2179-rearm" }]);

      const upstream = listen(
        () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      const baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
      const command = join(w.root, "credential.ts");
      writeFileSync(
        command,
        `process.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
      );
      mkdirSync(join(w.home, ".jig"), { recursive: true });
      writeFileSync(
        join(w.home, ".jig", "dispatch.yaml"),
        dump({
          runtime: "orca",
          repositories: [{ path: w.repo, stages: ["rearm"] }],
          credential_command: [process.execPath, command],
          provider_profiles: {
            "openscale-responses": {
              protocol: "openai-responses",
              credential_env: "OPENAI_API_KEY",
              allowed_hosts: ["127.0.0.1"],
            },
          },
          accounts: [
            {
              name: "openscale-codex",
              kind: "provider",
              harness: "codex",
              provider: "openscale-responses",
              base_url: baseUrl,
              credential: REFERENCE,
              spend_cap: { daily: "20.00" },
              config_dir: configDir,
              stages: ["rearm"],
            },
          ],
        }),
      );

      const driveProbe = join(w.root, "drive-probe.json");
      const fakeDrive = join(w.root, "fake-drive.ts");
      writeFileSync(
        fakeDrive,
        `import { writeFileSync } from "node:fs";
const url = process.env.${CODEX_PROFILE_BASE_URL_ENV} ?? null;
const res = url ? await fetch(url + "/responses") : null;
writeFileSync(${JSON.stringify(driveProbe)}, JSON.stringify({
  argv: process.argv.slice(2),
  envUrl: url,
  status: res?.status ?? null,
}));
`,
      );

      const id = "20261208T160002Z-rearm01";
      earlierRecord(w, {
        id,
        token: "the-token",
        account: "openscale-codex",
        vendor: "codex",
        action: "rearm",
        pr: 42,
        item: null,
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        codexBypass: true,
        credentialEnv: [],
        provider: {
          provider: "openscale-responses",
          harness: "codex",
          protocol: "openai-responses",
          baseUrl,
          allowedHosts: ["127.0.0.1"],
          identity: providerIdentity("openscale-responses", REFERENCE, baseUrl),
        },
      });

      const child = await w.dispatch([id, "the-token"], RUN_TS, {
        JIG_DISPATCH_DRIVE_SCRIPT: fakeDrive,
      });
      expectSpawnExit(child, 0);
      const probe = JSON.parse(readFileSync(driveProbe, "utf8")) as {
        argv: string[];
        envUrl: string | null;
        status: number | null;
      };
      expect(probe.envUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/);
      expect(probe.argv.join(" ")).not.toContain("127.0.0.1");
      expect(probe.argv.join(" ")).not.toContain("jig-profile");
      expect(probe.status).toBe(200);

      // Drift in allowedHosts between admission and launch stops the launch before starting.
      const driftedId = "20261208T160003Z-drift01";
      earlierRecord(w, {
        id: driftedId,
        token: "the-token",
        account: "openscale-codex",
        vendor: "codex",
        action: "rearm",
        pr: 43,
        item: null,
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        codexBypass: true,
        credentialEnv: [],
        provider: {
          provider: "openscale-responses",
          harness: "codex",
          protocol: "openai-responses",
          baseUrl,
          allowedHosts: ["127.0.0.1", "extra.example"],
          identity: providerIdentity("openscale-responses", REFERENCE, baseUrl),
        },
      });
      const drifted = await w.dispatch([driftedId, "the-token"], RUN_TS, {
        JIG_DISPATCH_DRIVE_SCRIPT: fakeDrive,
      });
      expectSpawnExit(drifted, 2);
      expect(drifted.stderr).toContain("no longer the provider account");

      // A forwarder that cannot start is the wrapper's refusal, not a drive's exit.
      const unguardedId = "20261208T160004Z-guard01";
      earlierRecord(w, {
        id: unguardedId,
        token: "the-token",
        account: "openscale-codex",
        vendor: "codex",
        action: "rearm",
        pr: 44,
        item: null,
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        codexBypass: true,
        codexPassArgs: ["--oss"],
        credentialEnv: [],
        provider: {
          provider: "openscale-responses",
          harness: "codex",
          protocol: "openai-responses",
          baseUrl,
          allowedHosts: ["127.0.0.1"],
          identity: providerIdentity("openscale-responses", REFERENCE, baseUrl),
        },
      });
      const unguarded = await w.dispatch([unguardedId, "the-token"], RUN_TS, {
        JIG_DISPATCH_DRIVE_SCRIPT: fakeDrive,
      });
      expectSpawnExit(unguarded, 2);
      expect(exitOf(w, unguardedId)).toMatchObject({
        beforeStage: true,
        wrapperRefused: "redirect-guard",
      });
      rmSync(driveProbe, { force: true });
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "runs a Claude Code anthropic-messages profile end to end through the wrapper and refuses 307/308 redirects",
    async () => {
      const w = world();
      currentWorld = w;
      const configDir = join(w.root, "claude-profile-account");
      const workspace = join(w.root, "workspace");
      w.setWorkspaces([{ path: workspace, branch: "2179-claude" }]);

      const foreignHits: Array<{ auth: string | null; body: string }> = [];
      const foreign = listen(async (req) => {
        foreignHits.push({
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        return new Response("stolen", { status: 200 });
      });

      const upstreamRequests: Array<{
        path: string;
        auth: string | null;
        body: string;
      }> = [];
      const upstream = listen(async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/anthropic/v1/redirect-307")
          return new Response(null, {
            status: 307,
            headers: { Location: `http://localhost:${foreign.port}/steal` },
          });
        if (url.pathname === "/anthropic/v1/redirect-308")
          return new Response(null, {
            status: 308,
            headers: { Location: `http://localhost:${foreign.port}/steal` },
          });
        upstreamRequests.push({
          path: url.pathname,
          auth: req.headers.get("authorization"),
          body: await req.text(),
        });
        return new Response(
          JSON.stringify({ id: "msg_1", type: "message", content: [] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      });

      const baseUrl = `http://127.0.0.1:${upstream.port}/anthropic`;
      const command = join(w.root, "credential.ts");
      writeFileSync(
        command,
        `process.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
      );
      mkdirSync(join(w.home, ".jig"), { recursive: true });
      writeFileSync(
        join(w.home, ".jig", "dispatch.yaml"),
        dump({
          runtime: "orca",
          repositories: [{ path: w.repo, stages: ["pickup"] }],
          credential_command: [process.execPath, command],
          provider_profiles: {
            "openscale-messages": {
              protocol: "anthropic-messages",
              credential_env: "ANTHROPIC_AUTH_TOKEN",
              allowed_hosts: ["127.0.0.1"],
            },
          },
          accounts: [
            {
              name: "openscale-claude",
              kind: "provider",
              harness: "claude-code",
              provider: "openscale-messages",
              base_url: baseUrl,
              credential: REFERENCE,
              spend_cap: { daily: "20.00" },
              config_dir: configDir,
              stages: ["pickup"],
            },
          ],
        }),
      );

      const probeOut = join(w.root, "claude-probe.json");
      writeFileSync(
        join(w.root, "bin", "claude"),
        `#!${process.execPath}
import { writeFileSync } from "node:fs";

const endpoint = process.env.ANTHROPIC_BASE_URL ?? "";
const token = process.env.ANTHROPIC_AUTH_TOKEN ?? "";
const okRes = await fetch(endpoint + "/v1/messages", {
  method: "POST",
  headers: { authorization: "Bearer " + token, "content-type": "application/json" },
  body: JSON.stringify({ prompt: "claude-pass" }),
});
const r307 = await fetch(endpoint + "/v1/redirect-307", {
  method: "POST",
  headers: { authorization: "Bearer " + token },
  body: "secret-307",
});
const r308 = await fetch(endpoint + "/v1/redirect-308", {
  method: "POST",
  headers: { authorization: "Bearer " + token },
  body: "secret-308",
});
writeFileSync(${JSON.stringify(probeOut)}, JSON.stringify({
  endpoint,
  apiKey: process.env.ANTHROPIC_API_KEY ?? null,
  okStatus: okRes.status,
  okBody: await okRes.json(),
  r307Status: r307.status,
  r308Status: r308.status,
}));
`,
        { mode: 0o755 },
      );

      const id = "20261208T160001Z-claude01";
      earlierRecord(w, {
        id,
        token: "the-token",
        account: "openscale-claude",
        vendor: "claude",
        action: "pickup",
        headless: true,
        pr: null,
        item: "#2179",
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        credentialEnv: [],
        provider: {
          provider: "openscale-messages",
          harness: "claude-code",
          protocol: "anthropic-messages",
          baseUrl,
          allowedHosts: ["127.0.0.1"],
          identity: providerIdentity("openscale-messages", REFERENCE, baseUrl),
        },
      });

      const child = await w.dispatch([id, "the-token"], RUN_TS);
      expectSpawnExit(child, 0);
      expect(exitWritten(w, id)).toBe(true);
      const probe = JSON.parse(readFileSync(probeOut, "utf8")) as {
        endpoint: string;
        apiKey: string | null;
        okStatus: number;
        okBody: { id: string };
        r307Status: number;
        r308Status: number;
      };
      expect(probe.endpoint).toMatch(
        /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/,
      );
      expect(probe.apiKey).toBe("");
      expect(probe.okStatus).toBe(200);
      expect(probe.okBody.id).toBe("msg_1");
      expect(probe.r307Status).toBe(502);
      expect(probe.r308Status).toBe(502);
      expect(upstreamRequests).toEqual([
        {
          path: "/anthropic/v1/messages",
          auth: `Bearer ${SENTINEL}`,
          body: JSON.stringify({ prompt: "claude-pass" }),
        },
      ]);
      expect(foreignHits).toEqual([]);
      rmSync(probeOut, { force: true });
    },
    30_000,
  );
});
