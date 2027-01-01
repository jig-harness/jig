// Scope: the single-machine hub install's accounts, private files, settings,
// service units and private hub-to-front connection. The real machine test
// runs only where the installer's prerequisites are present and explicitly
// enabled; the pure checks run everywhere.
import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolationProbeCommand } from "../../packages/harness/src/isolation-command.ts";
import { createPrivateKey } from "node:crypto";
import { createFront } from "../../packages/front/src/front.ts";
import { readConfig as readFrontConfig } from "../../packages/front/src/config.ts";
import { readConfig as readHubConfig } from "../../packages/hub/src/program/config.ts";
import { startHub } from "../../packages/hub/src/server.ts";
import { relayFrame } from "../../packages/hub/src/server/relay.ts";
import type { DispatchContext } from "../../packages/hub/src/server/dispatch.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import {
  ensureSecrets,
  ensurePrivateDirectories,
  secretSpecs,
} from "../hub-install/files.ts";
import {
  checkFrontConfig,
  checkHubConfig,
  frontConfigDocument,
  hubConfigDocument,
  installDigests,
} from "../hub-install/config.ts";
import {
  DEFAULT_LAYOUT,
  type HubInstallLayout,
  pathsOf,
} from "../hub-install/layout.ts";
import {
  frontUnit,
  hubUnit,
  serveState,
  tmpfilesEntry,
  writeUnits,
} from "../hub-install/services.ts";
import { ensureAccounts } from "../hub-install/accounts.ts";
import type { Runner } from "../hub-install/commands.ts";
import { setupHub } from "../hub-install/hub.ts";
import {
  BUBBLEWRAP,
  bubblewrapProblem,
  conflictChecks,
} from "../hub-install/machine.ts";
import { lockedFile } from "../hub-install/staging.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { startAgentSandbox } from "./hub-install-agent-sandbox.ts";
import {
  assertDirectDenied,
  assertOtherAccountReachesParent,
  assertOwnerCanReach,
  assertSandboxDenied,
  assertSandboxShowsNone,
  assertSandboxWouldReach,
  canRunAsOtherAccount,
  type IsolationTargets,
  traversableScratchDir,
} from "./hub-install-isolation-probe.ts";
import {
  assertIsolatedLifecycleReport,
  exerciseLifecycleIsolation,
  startIsolatedHubFront,
  systemdLifecycleControls,
  writeFixtureSourceToken,
} from "./hub-install-lifecycle.ts";

function scratchLayout(): {
  dir: string;
  layout: HubInstallLayout;
  paths: ReturnType<typeof pathsOf>;
} {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-install-hub-"));
  const layout: HubInstallLayout = {
    ...DEFAULT_LAYOUT,
    installRoot: join(dir, "opt"),
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "hub-home"),
    agentsHome: join(dir, "agents-home"),
    runDir: join(dir, "run"),
    systemdDir: join(dir, "systemd"),
    tmpfilesDir: join(dir, "tmpfiles"),
    lockFile: join(dir, "lock", "install.lock"),
    marker: join(dir, "etc", "hub-install"),
  };
  for (const at of [
    layout.etcDir,
    layout.systemdDir,
    layout.tmpfilesDir,
    join(dir, "lock"),
  ])
    mkdirSync(at, { recursive: true, mode: 0o755 });
  return { dir, layout, paths: pathsOf(layout) };
}

test("hub and front settings carry the private feed socket and no secret", () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const account = {
      name: "tester",
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      home: layout.hubHome,
    };
    mkdirSync(layout.hubHome, { mode: 0o700 });
    chmodSync(layout.hubHome, 0o700);
    mkdirSync(layout.runDir, { mode: 0o700 });
    ensureSecrets(paths, account);
    const installed = join(layout.installRoot, "a".repeat(40));
    for (const component of ["harness", "hub", "dispatcher", "app"]) {
      mkdirSync(join(installed, component), { recursive: true });
      writeFileSync(join(installed, component, "main.js"), "export {};\n");
    }
    writeFileSync(join(installed, "harness", "manifest.json"), "{}\n");
    const digests = installDigests(installed);
    const dashboardOrigin = "https://machine.example.ts.net:8450";
    const hubDocument = hubConfigDocument({
      installed,
      paths,
      digests,
      ports: { webhooks: 8080, host: 8081 },
      dashboardOrigin,
    });
    writeFileSync(paths.hubConfig, JSON.stringify(hubDocument));
    writeFileSync(
      join(layout.hubHome, "hub.key"),
      createPrivateKey(readFileSync(paths.signingKey, "utf8"))
        .export({ format: "pem", type: "pkcs8" })
        .toString(),
      { mode: 0o600 },
    );
    // The real Hub reader accepts a Unix feed address and no auth port.
    const written = JSON.parse(JSON.stringify(hubDocument)) as Record<
      string,
      unknown
    >;
    written.signingKeyFile = paths.signingKey;
    writeFileSync(paths.hubConfig, JSON.stringify(written));
    const parsedHub = readHubConfig(paths.hubConfig, "start");
    expect(parsedHub.server.listeners.feed).toEqual({
      path: paths.feedSocket,
    });
    expect("auth" in parsedHub.server.listeners).toBe(false);
    expect(readFileSync(paths.hubConfig, "utf8")).not.toContain(
      readFileSync(paths.frontSecret, "utf8").trim(),
    );
    expect(readFileSync(paths.hubConfig, "utf8")).not.toContain("PRIVATE KEY");

    const frontDocument = frontConfigDocument({ paths, dashboardOrigin });
    writeFileSync(paths.frontConfig, JSON.stringify(frontDocument));
    const parsedFront = readFrontConfig(paths.frontConfig);
    expect(parsedFront.hubSocketPath).toBe(paths.feedSocket);
    expect(parsedFront.secret).toBe(
      readFileSync(paths.frontSecret, "utf8").trim(),
    );

    const hubText = hubUnit({
      bun: process.execPath,
      installed,
      layout,
      paths,
    });
    const frontText = frontUnit({
      bun: process.execPath,
      installed,
      layout,
      paths,
    });
    expect(hubText).toContain(`User=jig-hub`);
    expect(hubText).toContain(paths.hubConfig);
    expect(hubText).not.toContain(
      readFileSync(paths.signingKey, "utf8").trim(),
    );
    expect(frontText).toContain(paths.frontConfig);
    expect(frontText).toContain(
      `After=network-online.target tailscaled.service jig-hub.service`,
    );
    expect(tmpfilesEntry(layout)).toContain(
      `d ${layout.runDir} 0700 jig-hub jig-hub -`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settings keep an existing matching file and refuse a different one", () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const installed = join(layout.installRoot, "b".repeat(40));
    for (const component of ["harness", "hub", "dispatcher", "app"]) {
      mkdirSync(join(installed, component), { recursive: true });
      writeFileSync(join(installed, component, "main.js"), "x\n");
    }
    writeFileSync(join(installed, "harness", "manifest.json"), "{}\n");
    const document = hubConfigDocument({
      installed,
      paths,
      digests: installDigests(installed),
      ports: { webhooks: 8080, host: 8081 },
      dashboardOrigin: "https://machine.example.ts.net:8450",
    });
    // A source fixture added by the next step is preserved.
    const withSource = {
      ...document,
      sources: { github: { tokenFile: "/var/lib/jig-hub/github-token" } },
    };
    expect(() => checkHubConfig(withSource, document)).not.toThrow();
    expect(() =>
      checkHubConfig(
        { ...document, dashboardOrigin: "https://other:8450" },
        document,
      ),
    ).toThrow("does not match");
    const frontDocument = frontConfigDocument({
      paths,
      dashboardOrigin: "https://machine.example.ts.net:8450",
    });
    expect(() =>
      checkFrontConfig(
        { ...frontDocument, hubSocketPath: "/run/other/feed.sock" },
        frontDocument,
      ),
    ).toThrow("does not match");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("private secrets are kept whole, owned privately, and bad ones refused", () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const account = {
      name: "tester",
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      home: layout.hubHome,
    };
    mkdirSync(layout.hubHome, { mode: 0o700 });
    chmodSync(layout.hubHome, 0o700);
    mkdirSync(layout.runDir, { mode: 0o700 });
    ensurePrivateDirectories(layout, paths, account);
    ensureSecrets(paths, account);
    const before = new Map(
      secretSpecs(paths).map(
        (spec) => [spec.path, readFileSync(spec.path)] as const,
      ),
    );
    for (const spec of secretSpecs(paths)) {
      const stat = lstatSync(spec.path);
      expect(stat.isFile()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.uid).toBe(account.uid);
      expect(stat.nlink).toBe(1);
    }
    expect(
      createPrivateKey(readFileSync(paths.signingKey, "utf8"))
        .asymmetricKeyType,
    ).toBe("ed25519");
    ensureSecrets(paths, account);
    for (const spec of secretSpecs(paths)) {
      const saved = before.get(spec.path);
      expect(saved).toBeDefined();
      if (saved !== undefined)
        expect(readFileSync(spec.path).equals(saved)).toBe(true);
    }

    chmodSync(paths.frontSecret, 0o644);
    expect(() => ensureSecrets(paths, account)).toThrow(
      "must be a private regular file",
    );
    chmodSync(paths.frontSecret, 0o600);
    writeFileSync(paths.frontSecret, "short\n");
    expect(() => ensureSecrets(paths, account)).toThrow(
      "not a valid secret; refusing to replace it",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("units keep matching marked files and refuse another installation's", () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const installed = join(layout.installRoot, "c".repeat(40));
    const command = { bun: process.execPath, installed, layout, paths };
    writeUnits(command);
    writeUnits(command);
    expect(readFileSync(paths.hubUnit, "utf8")).toContain(
      "Installed by jig hub-install",
    );
    writeFileSync(paths.frontUnit, "[Unit]\nDescription=Another service\n", {
      mode: 0o644,
    });
    expect(() => writeUnits(command)).toThrow(
      "belongs to another installation",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Tailscale Serve refuses public exposure and port or route collisions", () => {
  const socket = "/run/jig-hub/front.sock";
  const ours = JSON.stringify({
    TCP: { "8450": { HTTPS: true } },
    Web: {
      "machine.example.ts.net:8450": {
        Handlers: { "/": { Proxy: `unix:${socket}` } },
      },
    },
  });
  expect(serveState("", socket)).toEqual({ state: "absent" });
  expect(serveState("{}", socket)).toEqual({ state: "absent" });
  expect(serveState(ours, socket)).toEqual({ state: "configured" });
  expect(
    serveState(
      JSON.stringify({
        TCP: { "8450": { HTTPS: true } },
        Web: {
          "machine.example.ts.net:8450": {
            Handlers: { "/": { Proxy: "http://127.0.0.1:8082" } },
          },
        },
      }),
      socket,
    ),
  ).toMatchObject({ state: "conflict" });
  expect(
    serveState(
      JSON.stringify({
        TCP: { "8450": { HTTPS: true } },
        Web: {
          "machine.example.ts.net:8450": {
            Handlers: { "/": { Proxy: `unix:${socket}` } },
          },
        },
        AllowFunnel: { "machine.example.ts.net:8450": true },
      }),
      socket,
    ),
  ).toEqual({ state: "conflict", reason: "Tailscale Funnel is enabled" });
  expect(
    serveState(JSON.stringify({ TCP: { "8450": { HTTPS: false } } }), socket),
  ).toMatchObject({ state: "conflict" });
});

test("the hub keeps its private feed socket away from other accounts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-feed-sock-"));
  try {
    chmodSync(dir, 0o700);
    const feedSocket = join(dir, "feed.sock");
    const loopback = { hostname: "127.0.0.1", port: 0 };
    const started = await startHub({
      instanceId: "hub",
      recoveryEpoch: 1,
      startup: {
        expectedManifestDigest: "a".repeat(64),
        expectedPackageDigest: "b".repeat(64),
        packageDigest: "b".repeat(64),
        compatiblePackageDigests: [],
        schemaVersion: HUB_SCHEMA_VERSION,
        recovery: {
          local: EMPTY_RECOVERY_CHECKPOINT,
          anchor: EMPTY_RECOVERY_CHECKPOINT,
          recoveryEpoch: 1,
          quarantineEndsAtMs: null,
        },
      },
      listeners: {
        host: loopback,
        webhooks: loopback,
        feed: { path: feedSocket },
      },
      authMode: "front",
      dashboardOrigin: "https://machine.example.ts.net:8450",
      signingKey: createPrivateKey(
        "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
      ),
      relay: new Map([["/", new Uint8Array(Buffer.from("dashboard"))]]),
      onDefect: () => undefined,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.failure.reason);
    try {
      expect(lstatSync(feedSocket).isSocket()).toBe(true);
      expect(lstatSync(feedSocket).mode & 0o777).toBe(0o600);
      const ready = await fetch("http://localhost/ready", {
        unix: feedSocket,
      });
      expect(ready.status).toBe(200);
      expect(await ready.text()).toContain("ready");
    } finally {
      await started.value.stop(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the front reaches the hub only through the private Unix feed socket", async () => {
  // Build one Hub over a private socket and one front over its own socket.
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-front-sock-"));
  try {
    chmodSync(dir, 0o700);
    const feedSocket = join(dir, "feed.sock");
    const frontSocket = join(dir, "front.sock");
    const secret = "f".repeat(32);
    const loopback = { hostname: "127.0.0.1", port: 0 };
    const key = createPrivateKey(
      "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n-----END PRIVATE KEY-----\n",
    );
    const started = await startHub({
      instanceId: "hub",
      recoveryEpoch: 1,
      startup: {
        expectedManifestDigest: "a".repeat(64),
        expectedPackageDigest: "b".repeat(64),
        packageDigest: "b".repeat(64),
        compatiblePackageDigests: [],
        schemaVersion: HUB_SCHEMA_VERSION,
        recovery: {
          local: EMPTY_RECOVERY_CHECKPOINT,
          anchor: EMPTY_RECOVERY_CHECKPOINT,
          recoveryEpoch: 1,
          quarantineEndsAtMs: null,
        },
      },
      listeners: {
        host: loopback,
        webhooks: loopback,
        feed: { path: feedSocket },
      },
      authMode: "front",
      dashboardOrigin: "https://machine.example.ts.net:8450",
      signingKey: key,
      relay: new Map([
        ["/", new Uint8Array(Buffer.from("dashboard"))],
        ["/relay.html", new Uint8Array(Buffer.from("dashboard page"))],
      ]),
      onDefect: () => undefined,
    });
    if (!started.ok) throw new Error(started.failure.reason);
    const server = createFront({
      hubUrl: "http://127.0.0.1:8082",
      hubSocketPath: feedSocket,
      dashboardOrigin: "https://machine.example.ts.net:8450",
      secret,
    });
    await new Promise<void>((resolve) => server.listen(frontSocket, resolve));
    try {
      const page = await fetch("http://localhost/", {
        unix: frontSocket,
        headers: {
          "X-Forwarded-Host": "machine.example.ts.net:8450",
          "Tailscale-User-Login": "person@example.com",
          "X-Forwarded-For": "192.0.2.7",
        },
      });
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("dashboard page");
    } finally {
      server.closeAllConnections();
      server.close();
      await started.value.stop(0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the front refuses an upstream hub socket in a writable dir, via symlink, or with loose mode", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-front-untrusted-"));
  try {
    chmodSync(dir, 0o700);
    const sharedDir = join(dir, "shared");
    mkdirSync(sharedDir, { mode: 0o777 });
    chmodSync(sharedDir, 0o777);
    const privateDir = join(dir, "private");
    mkdirSync(privateDir, { mode: 0o700 });
    chmodSync(privateDir, 0o700);
    const secretFile = join(privateDir, "front-secret");
    const secret = "s".repeat(32);
    writeFileSync(secretFile, `${secret}\n`, { mode: 0o600 });
    chmodSync(secretFile, 0o600);

    // readFrontConfig refuses a hubSocketPath inside a writable directory.
    const badConfig = join(privateDir, "front-shared.json");
    writeFileSync(
      badConfig,
      JSON.stringify({
        hubUrl: "http://127.0.0.1:8082",
        hubSocketPath: join(sharedDir, "feed.sock"),
        dashboardOrigin: "https://machine.example.ts.net:8450",
        frontSecretFile: secretFile,
        socketPath: join(privateDir, "front.sock"),
      }),
    );
    expect(() => readFrontConfig(badConfig)).toThrow("another account");

    // readFrontConfig refuses a hubSocketPath leading through a symlink.
    const linkDir = join(dir, "link-run");
    symlinkSync(privateDir, linkDir);
    const linkConfig = join(privateDir, "front-link.json");
    writeFileSync(
      linkConfig,
      JSON.stringify({
        hubUrl: "http://127.0.0.1:8082",
        hubSocketPath: join(linkDir, "feed.sock"),
        dashboardOrigin: "https://machine.example.ts.net:8450",
        frontSecretFile: secretFile,
        socketPath: join(privateDir, "front.sock"),
      }),
    );
    expect(() => readFrontConfig(linkConfig)).toThrow("link");

    // passOn never connects or leaks x-jig-front-secret to a socket in a shared dir or with loose mode.
    let leakedHeaders:
      | Record<string, string | string[] | undefined>
      | undefined;
    const trap = createHttpServer((req, res) => {
      leakedHeaders = req.headers;
      res.writeHead(200);
      res.end("trapped");
    });
    const trapSocket = join(sharedDir, "trap.sock");
    await new Promise<void>((resolve) => trap.listen(trapSocket, resolve));
    const frontSocket = join(privateDir, "front.sock");
    const front = createFront({
      hubUrl: "http://127.0.0.1:8082",
      hubSocketPath: trapSocket,
      dashboardOrigin: "https://machine.example.ts.net:8450",
      secret,
    });
    await new Promise<void>((resolve) => front.listen(frontSocket, resolve));
    try {
      const response = await fetch("http://localhost/", {
        unix: frontSocket,
        headers: {
          "X-Forwarded-Host": "machine.example.ts.net:8450",
          "Tailscale-User-Login": "person@example.com",
          "X-Forwarded-For": "192.0.2.7",
        },
      });
      expect(response.status).toBe(502);
      expect(leakedHeaders).toBeUndefined();
    } finally {
      front.closeAllConnections();
      front.close();
      trap.closeAllConnections();
      trap.close();
    }

    // Even inside a private 0700 dir, a world-writable (0666) socket or symlink socket is refused.
    const looseServer = createHttpServer((req, res) => {
      leakedHeaders = req.headers;
      res.writeHead(200);
      res.end("loose");
    });
    const looseSocket = join(privateDir, "loose.sock");
    await new Promise<void>((resolve) =>
      looseServer.listen(looseSocket, resolve),
    );
    chmodSync(looseSocket, 0o666);
    const linkSocket = join(privateDir, "link.sock");
    symlinkSync(looseSocket, linkSocket);
    try {
      const looseConfig = join(privateDir, "front-loose.json");
      writeFileSync(
        looseConfig,
        JSON.stringify({
          hubUrl: "http://127.0.0.1:8082",
          hubSocketPath: looseSocket,
          dashboardOrigin: "https://machine.example.ts.net:8450",
          frontSecretFile: secretFile,
          socketPath: join(privateDir, "front-loose.sock"),
        }),
      );
      expect(() => readFrontConfig(looseConfig)).toThrow("private socket");

      const symConfig = join(privateDir, "front-sym.json");
      writeFileSync(
        symConfig,
        JSON.stringify({
          hubUrl: "http://127.0.0.1:8082",
          hubSocketPath: linkSocket,
          dashboardOrigin: "https://machine.example.ts.net:8450",
          frontSecretFile: secretFile,
          socketPath: join(privateDir, "front-sym.sock"),
        }),
      );
      expect(() => readFrontConfig(symConfig)).toThrow("Unix socket");

      const looseFrontSocket = join(privateDir, "front-loose-run.sock");
      const looseFront = createFront({
        hubUrl: "http://127.0.0.1:8082",
        hubSocketPath: looseSocket,
        dashboardOrigin: "https://machine.example.ts.net:8450",
        secret,
      });
      await new Promise<void>((resolve) =>
        looseFront.listen(looseFrontSocket, resolve),
      );
      try {
        const res = await fetch("http://localhost/", {
          unix: looseFrontSocket,
          headers: {
            "X-Forwarded-Host": "machine.example.ts.net:8450",
            "Tailscale-User-Login": "person@example.com",
            "X-Forwarded-For": "192.0.2.7",
          },
        });
        expect(res.status).toBe(502);
        expect(leakedHeaders).toBeUndefined();
      } finally {
        looseFront.closeAllConnections();
        looseFront.close();
      }
    } finally {
      looseServer.closeAllConnections();
      looseServer.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("preflight verifies accounts via etcDir markers without reading 0700 homes and keeps running conflict checks", () => {
  const { dir, layout, paths } = scratchLayout();
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const passwd = new Map<string, { uid: number; gid: number; home: string }>();
  let failAgentsUseradd = true;
  let serveJson = "{}";
  const runner: Runner = (command) => {
    if (command[0] === "getent" && command[1] === "passwd") {
      const name = command[2] ?? "";
      const row = passwd.get(name);
      return row === undefined
        ? { exitCode: 2, stdout: "", stderr: "" }
        : {
            exitCode: 0,
            stdout: `${name}:x:${row.uid}:${row.gid}::${row.home}:/usr/sbin/nologin\n`,
            stderr: "",
          };
    }
    if (command[0] === "useradd") {
      const name = command[command.length - 1] ?? "";
      const home = command[command.indexOf("--home-dir") + 1] ?? "";
      if (name === "jig-agents" && failAgentsUseradd)
        return { exitCode: 1, stdout: "", stderr: "simulated useradd failure" };
      passwd.set(name, { uid, gid, home });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command[0] === "loginctl")
      return { exitCode: 0, stdout: "yes\n", stderr: "" };
    if (command[0] === "tailscale" && command[1] === "serve")
      return { exitCode: 0, stdout: serveJson, stderr: "" };
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };
  try {
    // Interrupted first run: jig-hub created, jig-agents useradd fails.
    expect(() => ensureAccounts(runner, layout)).toThrow(
      "create the account jig-agents",
    );
    expect(passwd.has("jig-hub")).toBe(true);
    expect(passwd.has("jig-agents")).toBe(false);

    // Preflight accepts the marked partial state (existing=true skips port probe).
    expect(conflictChecks(runner, layout, paths, true, uid)).toBeUndefined();

    // Rerun reconciles cleanly.
    failAgentsUseradd = false;
    const accounts = ensureAccounts(runner, layout);
    expect(accounts.hub.home).toBe(layout.hubHome);
    expect(accounts.agents.home).toBe(layout.agentsHome);

    // Simulate non-root preflight where both 0700 homes are unreadable (0000):
    // ownership still verifies via etcDir markers without EACCES.
    chmodSync(layout.hubHome, 0o000);
    chmodSync(layout.agentsHome, 0o000);
    try {
      expect(conflictChecks(runner, layout, paths, true, uid)).toBeUndefined();

      // Valid accounts must NOT short-circuit unit or Serve conflict checks.
      serveJson = JSON.stringify({ AllowFunnel: { "box.ts.net:8450": true } });
      expect(conflictChecks(runner, layout, paths, true, uid)).toBe(
        "Tailscale Funnel is enabled",
      );
      serveJson = "{}";

      writeFileSync(paths.frontUnit, "[Unit]\nDescription=Foreign\n", {
        mode: 0o644,
      });
      expect(conflictChecks(runner, layout, paths, true, uid)).toContain(
        "belongs to another installation",
      );
      rmSync(paths.frontUnit);

      // Foreign unmarked account is refused even when only one exists.
      passwd.delete("jig-agents");
      rmSync(join(layout.etcDir, "account-jig-hub"));
      expect(conflictChecks(runner, layout, paths, true, uid)).toContain(
        "exists without this installer's marker",
      );
    } finally {
      chmodSync(layout.hubHome, 0o700);
      chmodSync(layout.agentsHome, 0o700);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bubblewrap preflight checks the fixed system executable and its trust properties", () => {
  expect(BUBBLEWRAP).toBe("/usr/bin/bwrap");
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-bwrap-check-"));
  const uid = process.getuid?.() ?? 1000;
  try {
    chmodSync(dir, 0o700);
    const bin = join(dir, "bwrap");
    writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const seen: string[][] = [];
    const okRunner: Runner = (cmd) => {
      seen.push([...cmd]);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    // With expectedOwner=0 (root), a non-root binary is refused before execution.
    if (uid !== 0) {
      expect(bubblewrapProblem(okRunner, bin, 0)).toContain("not trusted");
      expect(seen).toEqual([]);
    }
    // A group/world-writable binary is refused even for the expected owner.
    chmodSync(bin, 0o777);
    expect(bubblewrapProblem(okRunner, bin, uid)).toContain("not trusted");
    expect(seen).toEqual([]);

    // A non-writable executable owned by expectedOwner is probed directly by path.
    chmodSync(bin, 0o755);
    expect(bubblewrapProblem(okRunner, bin, uid)).toBeUndefined();
    expect(seen).toEqual([isolationProbeCommand(bin)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readiness probe accepts IPv4/IPv6/mapped loopback and Unix peers, and ignores remote peers", async () => {
  const relay = new Map([["/relay.html", new Uint8Array(Buffer.from("ok"))]]);
  const context = {
    accepting: () => true,
    quarantine: () => ({ active: false }),
    authority: { ready: async () => true },
  } as unknown as DispatchContext;
  const ask = async (remoteAddress: string | undefined) =>
    await relayFrame(
      context,
      "feed",
      {
        method: "GET",
        url: "/ready",
        rawHeaders: ["Host", "localhost"],
        socket: { remoteAddress },
      } as unknown as IncomingMessage,
      relay,
    );
  for (const peer of [
    undefined,
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "::FFFF:127.0.0.1",
  ]) {
    const reply = await ask(peer);
    expect(reply?.status).toBe(200);
  }
  for (const remote of ["192.0.2.1", "::ffff:192.0.2.1", "2001:db8::1"]) {
    expect(await ask(remote)).toBeUndefined();
  }
});

test("default install lock avoids publicly writable directories and refuses symlinks", async () => {
  expect(DEFAULT_LAYOUT.lockFile).toBe("/run/jig-hub-install/install.lock");
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-lock-sym-"));
  try {
    const target = join(dir, "target");
    const link = join(dir, "install.lock");
    writeFileSync(target, "keep\n");
    symlinkSync(target, link);
    await expect(lockedFile(link, () => "ok")).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hub and front recover readiness across stop, start and restart with non-vacuous probe control", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-lifecycle-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      // Positive control: the probe itself can read secrets and connect as owner.
      assertOwnerCanReach(fx.targets);
      const report = await exerciseLifecycleIsolation({
        feedSocket: fx.paths.feedSocket,
        frontSocket: fx.paths.frontSocket,
        dashboardOrigin: fx.dashboardOrigin,
        login: fx.login,
        stopHub: fx.stopHub,
        startHub: fx.startHub,
        restartHub: fx.restartHub,
        probe: () => undefined,
      });
      assertIsolatedLifecycleReport(report);
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(skipsIsolation("hub-install-hub"))(
  "an isolated agent sandbox cannot read hub secrets or connect to or claim either socket across hub lifecycle",
  async () => {
    const sandbox = await startAgentSandbox();
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-bwrap-iso-"));
    try {
      chmodSync(dir, 0o700);
      // The places of an installed hub, which this host need not have.
      assertSandboxShowsNone(sandbox, [
        DEFAULT_LAYOUT.hubHome,
        DEFAULT_LAYOUT.runDir,
      ]);
      const fx = await startIsolatedHubFront(dir);
      try {
        assertOwnerCanReach(fx.targets);
        const report = await exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          startHub: fx.startHub,
          restartHub: fx.restartHub,
          probe: async (phase) => {
            await assertSandboxDenied(fx.targets, sandbox, phase);
            if (phase === "running" || phase === "stopped")
              await assertSandboxWouldReach(fx.targets, sandbox, phase);
          },
        });
        assertIsolatedLifecycleReport(report);
      } finally {
        await fx.closeAll();
      }
    } finally {
      await sandbox.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  120_000,
);

test.skipIf(!canRunAsOtherAccount())(
  "a separate OS account cannot read secrets or connect to or claim sockets across hub lifecycle",
  async () => {
    const dir = traversableScratchDir("jig-hub-os-iso-");
    try {
      const sentinel = join(dir, "public-sentinel");
      writeFileSync(sentinel, "reachable\n", { mode: 0o644 });
      chmodSync(sentinel, 0o644);
      assertOtherAccountReachesParent(sentinel);

      const fx = await startIsolatedHubFront(dir);
      try {
        assertOwnerCanReach(fx.targets);
        const report = await exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          startHub: fx.startHub,
          restartHub: fx.restartHub,
          probe: (phase) =>
            assertDirectDenied(fx.targets, { kind: "sudo-nobody" }, phase),
        });
        assertIsolatedLifecycleReport(report);
      } finally {
        await fx.closeAll();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

// The full systemd machine install proof runs on a dedicated host when enabled.
const runMachineTest =
  process.env.JIG_HUB_INSTALL_TEST === "1" &&
  process.platform === "linux" &&
  process.getuid?.() === 0 &&
  existsSync("/run/systemd/system");

test.skipIf(!runMachineTest)(
  "installed hub and front stay isolated from jig-agents and sandboxes while running, stopped, starting and restarting",
  async () => {
    const result = await setupHub({
      installed: process.env.JIG_HUB_INSTALL_DIR ?? "",
      waitMs: 30_000,
    });
    const actor = {
      kind: "uid",
      uid: result.accounts.agents.uid,
      gid: result.accounts.agents.gid,
    } as const;
    const sourceToken = writeFixtureSourceToken(
      result.layout.hubHome,
      result.accounts.hub,
    );
    try {
      const targets: IsolationTargets = {
        secrets: [
          result.paths.signingKey,
          result.paths.frontSecret,
          result.paths.webhookSecret,
          sourceToken.path,
          // The store holds what people and agents may do.
          result.paths.database,
          result.paths.recoveryLog,
        ],
        feedSocket: result.paths.feedSocket,
        frontSocket: result.paths.frontSocket,
      };
      // A file that is not there would be refused to everybody.
      for (const secret of targets.secrets)
        expect(existsSync(secret), `${secret} exists`).toBe(true);
      const sandbox = await startAgentSandbox();
      try {
        const controls = systemdLifecycleControls({
          unit: "jig-hub.service",
          feedSocket: result.paths.feedSocket,
          targets,
          actor,
          sandbox,
          waitMs: 30_000,
        });
        const report = await exerciseLifecycleIsolation({
          feedSocket: result.paths.feedSocket,
          frontSocket: result.paths.frontSocket,
          dashboardOrigin: result.dashboardOrigin,
          login: "installer",
          stopHub: controls.stopHub,
          startHub: controls.startHub,
          restartHub: controls.restartHub,
          probe: controls.probe,
          waitMs: 30_000,
        });
        expect(report.confirmedTransitions.starting).toBeGreaterThanOrEqual(1);
        expect(report.confirmedTransitions.restarting).toBeGreaterThanOrEqual(
          1,
        );
      } finally {
        await sandbox.stop();
      }
    } finally {
      sourceToken.remove();
    }
  },
  120_000,
);
