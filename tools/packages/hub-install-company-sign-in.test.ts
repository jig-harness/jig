// Scope: the installer turning on sign-in with the company's identity
// provider: what it writes for the hub and the front, what it keeps and what
// it refuses.
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig as readFrontConfig } from "../../packages/front/src/config.ts";
import { readConfig as readHubConfig } from "../../packages/hub/src/program/config.ts";
import {
  readCompanySignIn,
  settleSettings,
} from "../hub-install/company-sign-in.ts";
import { readJson } from "../hub-install/config.ts";
import { ensureSecrets } from "../hub-install/files.ts";
import {
  DEFAULT_LAYOUT,
  type HubInstallPaths,
  pathsOf,
} from "../hub-install/layout.ts";
import { finishInstall, type MainOptions } from "../hub-install/main.ts";

const ORIGIN = "https://machine.example.ts.net:8450";
const SECRET = "fixture-client-secret";
const OIDC = {
  issuer: "https://company.example.com",
  clientId: "jig",
  scopes: ["openid", "groups"],
  endpointHosts: [],
  groupClaim: "groups",
  groupGrants: [
    {
      group: "engineers",
      repositories: "all",
      capabilities: ["work.read"],
      fleetScope: "none",
    },
  ],
};
const uid = process.getuid?.() ?? 0;
const owner = {
  name: "tester",
  uid,
  gid: process.getgid?.() ?? 0,
  home: "/",
};

let dir = "";
let paths: HubInstallPaths;
let secretFile = "";
let oidcFile = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jig-hub-install-oidc-"));
  paths = pathsOf({
    ...DEFAULT_LAYOUT,
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "hub"),
    runDir: join(dir, "run"),
  });
  for (const at of ["etc", "hub", "run"])
    mkdirSync(join(dir, at), { mode: 0o700 });
  ensureSecrets(paths, owner);
  secretFile = join(dir, "written-secret");
  oidcFile = join(dir, "oidc.json");
  writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 });
  writeOidc();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function writeOidc(change: Record<string, unknown> = {}): void {
  writeFileSync(
    oidcFile,
    JSON.stringify({ ...OIDC, clientSecretFile: secretFile, ...change }),
  );
}

const signIn = () => readCompanySignIn(oidcFile, paths, ORIGIN);

const settle = (named?: ReturnType<typeof signIn>) =>
  settleSettings({
    paths,
    installed: "/opt/jig/copy",
    digests: {
      manifest: "a".repeat(64),
      hub: "b".repeat(64),
      dispatcher: "c".repeat(64),
      relay: "d".repeat(64),
    },
    ports: { webhooks: 8080, host: 8081 },
    dashboardOrigin: ORIGIN,
    signIn: named,
    hub: owner,
    uid,
  });

const files = () =>
  [paths.hubConfig, paths.frontConfig].map((path) =>
    readFileSync(path, "utf8"),
  );

function expectTurnedOn(): void {
  const hub = readHubConfig(paths.hubConfig, "start");
  expect(hub.server.listeners).toMatchObject({
    feed: { path: paths.feedSocket },
    auth: { path: paths.authSocket },
  });
  expect(readJson(paths.hubConfig)).toMatchObject({
    authMode: "both",
    oidc: { ...OIDC, clientSecretFile: paths.oidcClientSecret },
  });
  expect(readFrontConfig(paths.frontConfig)).toMatchObject({
    hubSocketPath: paths.feedSocket,
    hubAuthSocketPath: paths.authSocket,
  });
}

test("a new install with the settings has company sign-in beside the front", () => {
  settle(signIn());
  expectTurnedOn();
  expect(readFileSync(paths.oidcClientSecret, "utf8").trim()).toBe(SECRET);
  expect(statSync(paths.oidcClientSecret).mode & 0o777).toBe(0o600);
  for (const text of files()) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(secretFile);
  }
});

test("an install without them stays with the front, and is kept as it is", () => {
  expect(settle()).toBe(false);
  const before = files();
  expect(settle()).toBe(false);
  expect(files()).toEqual(before);
  expect(readJson(paths.hubConfig)).toMatchObject({ authMode: "front" });
  expect(readJson(paths.frontConfig)).not.toHaveProperty("hubAuthSocketPath");
  expect(existsSync(paths.oidcClientSecret)).toBe(false);
});

test("turning it on keeps what a later step added", () => {
  settle();
  const sources = { github: { tokenFile: "/var/lib/jig-hub/github-token" } };
  const written = readJson(paths.hubConfig) as Record<string, unknown>;
  writeFileSync(paths.hubConfig, JSON.stringify({ ...written, sources }));
  expect(settle(signIn())).toBe(true);
  expect(readJson(paths.hubConfig)).toMatchObject({
    sources,
    authMode: "both",
  });
  // A later run that names no settings keeps the sign-in, and restarts nothing.
  const before = files();
  expect(settle()).toBe(false);
  expect(files()).toEqual(before);
});

test("settings taken out by hand stay out, and the same file turns it on again", () => {
  settle();
  const before = files().map((text) => JSON.parse(text));
  settle(signIn());
  const on = files();
  rmSync(paths.oidcClientSecret);
  expect(() => readHubConfig(paths.hubConfig, "start")).toThrow();
  const hub = JSON.parse(on[0] ?? "");
  const front = JSON.parse(on[1] ?? "");
  delete hub.oidc;
  delete hub.listeners.auth;
  delete front.hubAuthSocketPath;
  hub.authMode = "front";
  writeFileSync(paths.hubConfig, JSON.stringify(hub));
  writeFileSync(paths.frontConfig, JSON.stringify(front));
  readHubConfig(paths.hubConfig, "start");
  expect(settle()).toBe(false);
  expect(files().map((text) => JSON.parse(text))).toEqual(before);
  expect(settle(signIn())).toBe(true);
  expect(files()).toEqual(on);
  expectTurnedOn();
});

test("a run cut short between the two files is completed by the next", () => {
  settle();
  const front = readFileSync(paths.frontConfig);
  settle(signIn());
  writeFileSync(paths.frontConfig, front);
  expect(settle()).toBe(true);
  expectTurnedOn();
});

test("naming the settings again replaces the secret and has it read again", () => {
  settle(signIn());
  writeFileSync(secretFile, "another-client-secret\n");
  expect(settle(signIn())).toBe(true);
  expect(readFileSync(paths.oidcClientSecret, "utf8")).toBe(
    "another-client-secret\n",
  );
});

test("other settings than the hub's own are refused, and nothing changes", () => {
  settle(signIn());
  const before = files();
  writeOidc({ clientId: "another" });
  writeFileSync(secretFile, "another-client-secret\n");
  expect(() => settle(signIn())).toThrow("other oidc settings already");
  expect(files()).toEqual(before);
  expect(readFileSync(paths.oidcClientSecret, "utf8").trim()).toBe(SECRET);
});

test("another installation's front is refused before the hub changes", () => {
  settle();
  const written = readJson(paths.frontConfig) as Record<string, unknown>;
  writeFileSync(
    paths.frontConfig,
    JSON.stringify({ ...written, hubSocketPath: "/run/other/feed.sock" }),
  );
  const before = files();
  expect(() => settle(signIn())).toThrow("does not match");
  expect(files()).toEqual(before);
  expect(existsSync(paths.oidcClientSecret)).toBe(false);
});

test("settings the hub would refuse are refused by name, without the secret", () => {
  writeOidc({ issuer: "http://company.example.com" });
  expect(signIn).toThrow("Invalid oidc issuer");
  writeOidc({ clientSecret: SECRET });
  expect(signIn).toThrow(oidcFile);
  expect(signIn).not.toThrow(SECRET);
  writeOidc({ clientSecretFile: join(dir, "none") });
  expect(signIn).toThrow("cannot be read");
  rmSync(oidcFile);
  expect(signIn).toThrow("There is no oidc file");
});

test("a client secret others can read, or a link to one, is refused", () => {
  chmodSync(secretFile, 0o640);
  expect(signIn).toThrow("private regular file");
  chmodSync(secretFile, 0o600);
  const link = join(dir, "link");
  symlinkSync(secretFile, link);
  writeOidc({ clientSecretFile: link });
  expect(signIn).toThrow("cannot be read");
});

/** What the installer prints at its end, and whether it asked for a repository. */
async function ending(values: MainOptions) {
  const printed: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    printed.push(line);
  });
  let hasAsked = false;
  try {
    await finishInstall("/opt/jig/copy", values, async () => {
      hasAsked = true;
    });
  } finally {
    log.mockRestore();
  }
  return { hasAsked, text: printed.join("\n") };
}

test("naming only the sign-in's file ends well, and says what is left", async () => {
  const { hasAsked, text } = await ending({ key: "k", "oidc-file": oidcFile });
  expect(hasAsked).toBe(false);
  expect(text).toContain("Company sign-in is on.");
  expect(text).toContain(
    "tools/hub-install/doctor.ts --installed /opt/jig/copy",
  );
  expect(text).toContain("Delete your copy of the client secret");
  expect(text).toContain("without --oidc-file");
  // Neither the settings nor the secret's file is told.
  for (const told of [SECRET, secretFile, OIDC.issuer, "engineers"])
    expect(text).not.toContain(told);
});

test("an empty name of the sign-in's file is refused before anything else", () => {
  const installer = join(import.meta.dir, "../hub-install/main.ts");
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [process.execPath, installer, "--key", "/none", "--oidc-file="],
    { env: { ...process.env, HOME: dir } },
  );
  expect({ exitCode, stdout: stdout.toString() }).toEqual({
    exitCode: 2,
    stdout: "",
  });
  expect(stderr.toString()).toContain("--oidc-file names no file");
});

test.each<[what: string, values: MainOptions]>([
  ["nothing but the key", {}],
  ["a repository", { "oidc-file": "/f", repository: "acme/app" }],
  ["a token's file", { "oidc-file": "/f", "hub-token-file": "/t" }],
  ["an agent", { "oidc-file": "/f", agent: "codex" }],
  ["the join", { "oidc-file": "/f", join: "acme/app" }],
])("the installer goes on to the repository with %s", async (_what, values) => {
  expect(await ending({ key: "k", ...values })).toEqual({
    hasAsked: true,
    text: "",
  });
});
