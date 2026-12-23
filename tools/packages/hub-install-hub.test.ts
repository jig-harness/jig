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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateKey } from "node:crypto";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { readConfig as readFrontConfig } from "../../packages/front/src/config.ts";
import { readConfig as readHubConfig } from "../../packages/hub/src/program/config.ts";
import { startHub } from "../../packages/hub/src/server.ts";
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
import { setupHub } from "../hub-install/hub.ts";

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

// The destructive install proof runs on a dedicated machine when enabled.
const runMachineTest =
  process.env.JIG_HUB_INSTALL_TEST === "1" &&
  process.platform === "linux" &&
  process.getuid?.() === 0 &&
  existsSync("/run/systemd/system");

test.skipIf(!runMachineTest)(
  "installed hub and front stay isolated while the hub runs, stops and restarts",
  async () => {
    const result = await setupHub({
      installed: process.env.JIG_HUB_INSTALL_DIR ?? "",
      waitMs: 30_000,
    });
    const agents = result.accounts.agents;
    const secrets = [
      result.paths.signingKey,
      result.paths.frontSecret,
      result.paths.webhookSecret,
    ];
    const probe = `for f in ${secrets.map((one) => `'${one}'`).join(" ")}; do cat "$f" >/dev/null 2>&1 && exit 0; done; exit 1`;
    const asAgents = (program: string, args: readonly string[]) =>
      Bun.spawnSync([program, ...args], {
        uid: agents.uid,
        gid: agents.gid,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      });
    const denied = () => {
      expectSpawnExit(
        asAgents("/bin/sh", ["-c", probe]),
        1,
        "read hub secrets",
      );
      const connect = asAgents("/bin/sh", [
        "-c",
        `test ! -w '${result.layout.runDir}' && test ! -r '${result.layout.hubHome}'`,
      ]);
      expectSpawnExit(connect, 0, "enter the hub's private directories");
    };
    denied();
    await Bun.sleep(100);
    const hub = Bun.spawnSync(["systemctl", "stop", "jig-hub.service"], {
      timeout: 30_000,
    });
    expectSpawnExit(hub, 0, "stop hub");
    denied();
    const restart = Bun.spawn(["systemctl", "restart", "jig-hub.service"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 20; i++) denied();
    await restart.exited;
    denied();
  },
  120_000,
);
