// Scope: prove that (1) a running Hub keeps reading sources and verifying
// bindings across a GitHub App installation token renewal without a restart,
// and (2) the installed Hub bundle's `renew-github-token` command writes mode
// 0600 files by rename and raises a named alarm when App access is removed.
import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync, type KeyObject, verify } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createScriptedClock } from "../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { createSourceBindings } from "../../packages/hub/src/core/source-bindings/service.ts";
import type { SourceSubject } from "../../packages/hub/src/core/source-bindings/subjects.ts";
import type { IntakeDefect } from "../../packages/hub/src/intake/index.ts";
import { connectSources } from "../../packages/hub/src/program/sources.ts";
import {
  readSources,
  readToken,
} from "../../packages/hub/src/program/sources-config.ts";
import {
  GITHUB_TOKEN_RENEWAL_ALARM,
  renewGithubInstallationToken,
} from "../../packages/hub/src/program/token-renewal.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import { openIntakeStorage } from "./hub-intake-fixture.ts";
import { pullData } from "./hub-read-fixture.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import {
  PRELOAD,
  pullDelivery,
  REPO_PARTITION,
  SECRETS,
  sourcesConfig,
} from "./hub-sources-fixture.ts";
import {
  attested,
  githubRegistry,
  LOCATION,
  seed,
} from "./source-bindings/github-registry.ts";

const root = join(import.meta.dirname, "../..");
const INSTANCE = "test-hub";
const INSTALLATION_ID = "777001";
const APP_ID = "555001";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function createAppFixture() {
  const cwd = mkdtempSync(join(tmpdir(), "jig-hub-token-e2e-"));
  directories.push(cwd);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const privateKeyFile = join(cwd, "app-key.pem");
  writeFileSync(
    privateKeyFile,
    privateKey.export({ type: "pkcs8", format: "pem" }),
    { mode: 0o600 },
  );
  return { cwd, privateKey, publicKey, privateKeyFile };
}

function verifyBearerJwt(
  authHeader: string | null,
  publicKey: KeyObject,
): boolean {
  if (!authHeader?.startsWith("Bearer ")) return false;
  const parts = authHeader.slice("Bearer ".length).split(".");
  if (parts.length !== 3) return false;
  const [header, payload, signature] = parts;
  return verify(
    "RSA-SHA256",
    Buffer.from(`${header}.${payload}`),
    publicKey,
    Buffer.from(signature ?? "", "base64url"),
  );
}

test("the running Hub keeps reading sources and registries across a token renewal without a restart", async () => {
  const { cwd, publicKey, privateKeyFile } = createAppFixture();
  const registry = githubRegistry();
  seed(registry.repository, [{ "README.md": "Bindings.\n" }]);
  const bindings = createSourceBindings({
    store: registry.store({ as: "admin" }),
    location: LOCATION,
    nowMs: registry.clock.nowMs,
  });
  const subject: SourceSubject = {
    kind: "repository",
    forgeId: LOCATION.forgeId,
    ownerId: LOCATION.ownerId,
    repoId: "1001",
  };
  await bindings.activate(subject, {
    instanceId: INSTANCE,
    unresolvedSends: 0,
  });

  let activeToken = "ghs_installation_v1";
  let currentTitle = "Before renewal";
  const seenTokens: { path: string; token: string }[] = [];
  const clock = createScriptedClock({
    wallMs: Temporal.Instant.from("2026-12-20T09:00:00Z").epochMilliseconds,
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const [, host = "", ...rest] = pathname.split("/");
      const apiPath = rest.join("/");
      const auth = request.headers.get("authorization");

      // GitHub App token mint endpoint
      if (
        request.method === "POST" &&
        apiPath === `app/installations/${INSTALLATION_ID}/access_tokens`
      ) {
        if (!verifyBearerJwt(auth, publicKey))
          return Response.json({ message: "Bad JWT" }, { status: 401 });
        activeToken = "ghs_installation_v2";
        const expiresAt = Temporal.Instant.fromEpochMilliseconds(
          clock.wallMs() + 3_600_000,
        ).toString();
        return Response.json(
          { token: activeToken, expires_at: expiresAt },
          { status: 201 },
        );
      }

      if (auth !== `Bearer ${activeToken}`)
        return Response.json({ message: "Token expired" }, { status: 401 });

      // Source GraphQL reads vs registry REST/GraphQL reads
      if (apiPath === "graphql") {
        const body = await request.text();
        const op = /^query (\w+)/.exec(JSON.parse(body).query)?.[1] ?? "";
        if (op === "JigPull") {
          seenTokens.push({ path: "graphql:source", token: activeToken });
          return Response.json({
            data: {
              repository: {
                databaseId: 1001,
                nameWithOwner: "example-owner/sample",
                owner: { databaseId: Number(LOCATION.ownerId) },
                pullRequest: { ...pullData(), title: currentTitle },
              },
            },
          });
        }
        if (op === "JigCommit") {
          seenTokens.push({ path: "graphql:source", token: activeToken });
          return Response.json({
            data: {
              repository: {
                databaseId: 1001,
                nameWithOwner: "example-owner/sample",
                owner: { databaseId: Number(LOCATION.ownerId) },
                object: {
                  __typename: "Commit",
                  oid: pullData().headRefOid,
                  statusCheckRollup: null,
                },
              },
            },
          });
        }
        if (op === "JigPulls" || op === "JigIssues") {
          seenTokens.push({ path: "graphql:source", token: activeToken });
          return Response.json({
            data: {
              repository: {
                databaseId: 1001,
                nameWithOwner: "example-owner/sample",
                owner: { databaseId: Number(LOCATION.ownerId) },
                pullRequests: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
                issues: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          });
        }
        seenTokens.push({ path: "registry", token: activeToken });
        return await registry.fake.fetch(
          `https://${host}/${apiPath}${search}`,
          {
            method: request.method,
            headers: { authorization: "Bearer reader" },
            body,
          },
        );
      }

      seenTokens.push({ path: "registry", token: activeToken });
      // Registry API calls: forward to fake registry as its reader token.
      return await registry.fake.fetch(`https://${host}/${apiPath}${search}`, {
        method: request.method,
        headers: { authorization: "Bearer reader" },
      });
    },
  });

  try {
    const baseSources = sourcesConfig(cwd, registry);
    const sources = {
      registries: [
        {
          ...baseSources.registries[0],
          rulesetAttestations: attested(registry),
        },
      ],
      registryTokenFile: baseSources.registryTokenFile,
      github: baseSources.github,
    };
    writeFileSync(sources.registryTokenFile, `${activeToken}\n`, {
      mode: 0o600,
    });
    writeFileSync(sources.github.tokenFile, `${activeToken}\n`, {
      mode: 0o600,
    });

    const opened = openIntakeStorage();
    const { db } = opened;
    const defects: IntakeDefect[] = [];
    const storage = {
      ...opened.storage,
      fence: {
        instanceId: INSTANCE,
        coordinatorFenceToken: 1,
        recoveryEpoch: 1,
      },
      serving: () => true,
      async addPartition(partition: string) {
        db.query(
          "INSERT OR IGNORE INTO partition_head VALUES (?, ?, 0, NULL, NULL)",
        ).run(partition, partition.split(":")[0] ?? "");
        return { ok: true, changed: true };
      },
    } as unknown as RecoveredHubStorage;

    const routedFetch = (url: string, init?: RequestInit) => {
      const { host, pathname, search } = new URL(url);
      return fetch(new URL(`/${host}${pathname}${search}`, server.url), init);
    };

    const intake = connectSources({
      config: readSources(sources),
      secrets: SECRETS,
      instanceId: INSTANCE,
      storage,
      clock,
      fetch: routedFetch,
      onDefect: (defect) => defects.push(defect),
    });

    const titleOf = (database: Database) =>
      (
        database
          .query("SELECT title FROM source_item WHERE p = ?")
          .get(REPO_PARTITION) as { title: string } | null
      )?.title;

    const deliver = (action: string) => {
      const { body } = pullDelivery({ action });
      return intake.handlers.github?.({
        rawBody: new TextEncoder().encode(body),
        message: JSON.parse(body),
        signal: new AbortController().signal,
      } as never);
    };

    const pass = async (check: () => boolean, limitMs = 60_000) => {
      for (let passed = 0; passed < limitMs; passed += 1_000) {
        if (check()) return;
        await clock.advance(1_000);
        await Bun.sleep(10);
      }
      throw new HubFixtureError("timed out waiting for Hub source read");
    };

    await using _running = intake.start();

    // 1. Before renewal: Hub reads using v1 token.
    expect(await deliver("opened")).toMatchObject({ status: 202 });
    await pass(() => titleOf(db) === "Before renewal");
    expect(
      seenTokens.some((entry) => entry.token === "ghs_installation_v1"),
    ).toBe(true);

    // 2. Advance 15 minutes (past the 60s binding reuse window too) and run
    // renewal while the Hub keeps running; v1 is immediately rejected by GitHub.
    await clock.advance(15 * 60_000);
    const renewed = await renewGithubInstallationToken(
      {
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyFile,
        tokenFiles: [sources.registryTokenFile, sources.github.tokenFile],
        stateFile: join(cwd, "state.json"),
        requestTimeoutMs: 5_000,
      },
      { fetch: routedFetch, nowMs: clock.wallMs },
    );
    expect(renewed.ok).toBe(true);

    // 3. Without restarting the Hub, a new delivery re-verifies bindings and
    // reads the updated pull request title using v2.
    currentTitle = "After renewal";
    expect(await deliver("edited")).toMatchObject({ status: 202 });
    await pass(() => titleOf(db) === "After renewal");

    expect(
      seenTokens.some(
        (entry) =>
          entry.path === "graphql:source" &&
          entry.token === "ghs_installation_v2",
      ),
    ).toBe(true);
    expect(
      seenTokens.some(
        (entry) =>
          entry.path === "registry" && entry.token === "ghs_installation_v2",
      ),
    ).toBe(true);
    expect(defects).toEqual([]);
  } finally {
    await server.stop(true);
  }
}, 60_000);

test("the installed Hub bundle renews both files and alarms when App access is removed", async () => {
  await prepareProtocol();
  const { cwd, publicKey, privateKeyFile } = createAppFixture();
  const installed = join(cwd, "hub");
  await buildPackage(root, "packages/hub", installed);

  let accessAllowed = true;
  let tokenCounter = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (
        request.method !== "POST" ||
        pathname !==
          `/api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`
      )
        return new Response("not found", { status: 404 });
      if (!verifyBearerJwt(request.headers.get("authorization"), publicKey))
        return Response.json({ message: "Bad JWT" }, { status: 401 });
      if (!accessAllowed)
        return Response.json(
          { message: "Installation suspended or removed" },
          { status: 403 },
        );
      tokenCounter += 1;
      const expiresAt = Temporal.Instant.fromEpochMilliseconds(
        Temporal.Now.instant().epochMilliseconds + 3_600_000,
      ).toString();
      return Response.json(
        { token: `ghs_installed_token_${tokenCounter}`, expires_at: expiresAt },
        { status: 201 },
      );
    },
  });

  try {
    const registryTokenFile = join(cwd, "registry-token");
    const githubTokenFile = join(cwd, "github-token");
    const stateFile = join(cwd, "state.json");
    const alarmFile = join(cwd, "alarm.json");
    const renewConfigFile = join(cwd, "renew.json");
    writeFileSync(
      renewConfigFile,
      JSON.stringify({
        appId: APP_ID,
        installationId: INSTALLATION_ID,
        privateKeyFile,
        tokenFiles: [registryTokenFile, githubTokenFile],
        stateFile,
        alarmFile,
      }),
    );

    const env = {
      ...installEnv(cwd, join(cwd, "denied.log")),
      JIG_TEST_SOURCES_URL: server.url.href,
    };
    const runRenew = async () => {
      const proc = Bun.spawn(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          "--preload",
          PRELOAD,
          join(installed, "main.js"),
          "renew-github-token",
          renewConfigFile,
        ],
        { cwd, env, stdout: "pipe", stderr: "pipe" },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        proc.stdout.text(),
        proc.stderr.text(),
      ]);
      return { exitCode, stdout, stderr };
    };

    // 1. First renewal succeeds and writes both files mode 0600.
    const first = await runRenew();
    expectSpawnExit(first, 0, "first renew-github-token");
    const firstOut = JSON.parse(first.stdout);
    expect(firstOut.renewed.files).toBe(2);
    expect(firstOut.renewed.recovered).toBe(false);
    expect(readToken(registryTokenFile)).toBe("ghs_installed_token_1");
    expect(readToken(githubTokenFile)).toBe("ghs_installed_token_1");
    expect(statSync(registryTokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(githubTokenFile).mode & 0o777).toBe(0o600);
    expect(existsSync(alarmFile)).toBe(false);

    // 2. Drill with App access removed: exits 1, emits named alarm with expiry.
    accessAllowed = false;
    const drill = await runRenew();
    expectSpawnExit(drill, 1, "alarm drill renew-github-token");
    const { stderr } = drill;
    expect(stderr).not.toContain("PRIVATE KEY");
    expect(stderr).not.toContain("ghs_installed_token_1");
    const alarm = JSON.parse(stderr.trim());
    expect(alarm).toMatchObject({
      level: "error",
      event: "hub.github-token-renewal-alarm",
      alarm: GITHUB_TOKEN_RENEWAL_ALARM,
      reason: "app-access-denied",
      httpStatus: 403,
      currentTokenEndsAt: firstOut.renewed.expiresAt,
      expired: false,
      consecutiveFailures: 1,
    });
    expect(alarm.secondsRemaining).toBeGreaterThan(3000);
    expect(JSON.parse(readFileSync(alarmFile, "utf8"))).toEqual(alarm);
    // Existing token files remain untouched and usable.
    expect(readToken(registryTokenFile)).toBe("ghs_installed_token_1");
    expect(readToken(githubTokenFile)).toBe("ghs_installed_token_1");

    // 3. Restore access: next renewal writes token 2, clears alarm, emits recovery.
    accessAllowed = true;
    const recovered = await runRenew();
    expectSpawnExit(recovered, 0, "recovered renew-github-token");
    expect(JSON.parse(recovered.stdout).renewed.recovered).toBe(true);
    expect(JSON.parse(recovered.stderr.trim())).toMatchObject({
      level: "info",
      event: "hub.github-token-renewal-recovered",
      alarm: GITHUB_TOKEN_RENEWAL_ALARM,
      previousFailures: 1,
    });
    expect(readToken(registryTokenFile)).toBe("ghs_installed_token_2");
    expect(readToken(githubTokenFile)).toBe("ghs_installed_token_2");
    expect(existsSync(alarmFile)).toBe(false);
  } finally {
    await server.stop(true);
  }
}, 60_000);
