// Scope: `renew-tokens` of the installed Hub: what it asks GitHub for, what it
// leaves in the token files whatever fails, is killed or runs beside it, and
// that the App's key and a token never appear in what it prints.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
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
import { basename, dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import {
  parseToken,
  parseTokenPermissions,
  permissionsFile,
  tokenDigestOf,
  type TokenPermissions,
} from "../../packages/protocol/src/token-file.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { buildPackage } from "./build-package.ts";
import {
  type TokenIssuer,
  tokenIssuer,
  tokenRenewer,
} from "./token-issuer-fixture.ts";

const ROOT = join(import.meta.dir, "../..");
const PERSONAL = "ghp_examplepersonal";

let cwd = "";
let issuer: TokenIssuer;
let renewer: ReturnType<typeof tokenRenewer>;
let server: ReturnType<typeof Bun.serve>;
let hubFile = "";
let publisherFile = "";

beforeAll(async () => {
  cwd = mkdtempSync(join(tmpdir(), "jig-token-renewal-"));
  await prepareProtocol();
  await buildPackage(ROOT, "packages/hub", join(cwd, "hub"));
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      (await issuer.answer(request)) ?? new Response("", { status: 404 }),
  });
}, 60_000);
afterAll(async () => {
  await server?.stop(true);
  rmSync(cwd, { recursive: true, force: true });
});

beforeEach(() => {
  issuer = tokenIssuer();
  const files = join(cwd, crypto.randomUUID());
  mkdirSync(files, { mode: 0o700 });
  hubFile = join(files, "hub");
  publisherFile = join(files, "publisher");
  writeFileSync(hubFile, `${PERSONAL}\n`, { mode: 0o600 });
  renewer = tokenRenewer(cwd, issuer, server.url.href, [
    {
      file: hubFile,
      repositories: ["sample", ".jig-hub-authority"],
      permissions: { contents: "read", issues: "read" },
    },
    {
      file: publisherFile,
      repositories: ["sample"],
      permissions: { contents: "write", pull_requests: "write" },
    },
  ]);
});

const held = (file: string) => parseToken(readFileSync(file, "utf8"));
const rows = (text: string): Record<string, unknown>[] =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/** The key's own lines and every token are missing from a program's output. */
function expectNoSecret({
  stdout,
  stderr,
}: Record<"stdout" | "stderr", string>) {
  const output = stdout + stderr;
  expect(output).not.toMatch(/ghs_|ghp_|PRIVATE KEY|a-private-detail|eyJ/);
  for (const line of issuer.pem.split("\n").filter((one) => one.length > 20))
    expect(output).not.toContain(line);
}

test("each file gets a token of its own rights, privately, with its end", async () => {
  const ran = await renewer.renew();
  expectSpawnExit(ran, 0);
  expectNoSecret(ran);
  expect(issuer.issued.map(({ asked }) => asked)).toEqual([
    {
      repositories: ["sample", ".jig-hub-authority"],
      permissions: { contents: "read", issues: "read" },
    },
    {
      repositories: ["sample"],
      permissions: { contents: "write", pull_requests: "write" },
    },
  ]);
  for (const [at, file] of [hubFile, publisherFile].entries()) {
    const { token, endsAtMs, asked } = issuer.issued[at] ?? {};
    expect(held(file)?.token).toBe(token ?? "");
    expect(held(file)?.endsAt?.epochMilliseconds).toBe(endsAtMs);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.next`)).toBe(false);
    const statusPath = `${file}.status.json`;
    expect(existsSync(statusPath)).toBe(true);
    expect(statSync(statusPath).mode & 0o777).toBe(0o600);
    const statusText = readFileSync(statusPath, "utf8");
    expectNoSecret({ stdout: statusText, stderr: "" });
    const status = JSON.parse(statusText) as Record<string, unknown>;
    expect(status.ok).toBe(true);
    expect(status.endsAt).toBe(String(held(file)?.endsAt));
    expect(typeof status.checkedAt).toBe("string");
    expect(status.reason).toBeUndefined();
    const meta = permissionsFile(file);
    expect(statSync(meta).mode & 0o777).toBe(0o600);
    expect(existsSync(`${meta}.next`)).toBe(false);
    const parsedMeta = parseTokenPermissions(readFileSync(meta, "utf8"));
    expect(parsedMeta?.endsAt.epochMilliseconds).toBe(endsAtMs);
    expect(parsedMeta?.tokenDigest).toBe(tokenDigestOf(token ?? ""));
    expect(parsedMeta?.permissions).toEqual(
      (asked as { permissions?: TokenPermissions }).permissions,
    );
  }
  expect(rows(ran.stdout).map(({ event }) => event)).toEqual([
    "github-token-renewed",
    "github-token-renewed",
  ]);
});

test("each installation renews its own files, and one that fails leaves the other's renewed", async () => {
  const second = join(cwd, crypto.randomUUID());
  mkdirSync(second, { mode: 0o700 });
  const otherFile = join(second, "hub");
  writeFileSync(otherFile, `${PERSONAL}\n`, { mode: 0o600 });
  const asked = (file: string) => ({
    file,
    repositories: ["sample"],
    permissions: { issues: "read" },
  });
  const both = tokenRenewer(cwd, issuer, server.url.href, {
    installations: [
      { installationId: "4711", tokens: [asked(hubFile)] },
      { installationId: "4712", tokens: [asked(otherFile)] },
    ],
  });
  issuer.refuses = 403;
  issuer.refusing = "4711";
  const ran = await both.renew();
  expectSpawnExit(ran, 1);
  expectNoSecret(ran);
  // The first installation's file keeps the token in use.
  expect(held(hubFile)?.token).toBe(PERSONAL);
  expect(issuer.issued.map(({ installationId }) => installationId)).toEqual([
    "4712",
  ]);
  expect(held(otherFile)?.token).toBe(issuer.issued[0]?.token ?? "");
  expect(
    [...rows(ran.stdout), ...rows(ran.stderr)].map(
      ({ event, installationId }) => [event, installationId],
    ),
  ).toEqual([
    ["github-token-renewed", "4712"],
    ["github-token-renewal-failed", "4711"],
  ]);

  issuer.refuses = undefined;
  expectSpawnExit(await both.renew(), 0);
  expect(held(hubFile)?.token).toBe(issuer.issued[1]?.token ?? "");
});

test("sidecar and auxiliary renewal paths cannot collide across token entries", async () => {
  const dir = join(cwd, crypto.randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const base = join(dir, "publisher");
  for (const colliding of [
    `${base}.permissions`,
    `${base}.status.json`,
    `${base}.lock`,
  ]) {
    const bad = tokenRenewer(cwd, issuer, server.url.href, [
      {
        file: base,
        repositories: ["sample"],
        permissions: { contents: "write" },
      },
      {
        file: colliding,
        repositories: ["sample"],
        permissions: { issues: "read" },
      },
    ]);
    const ran = await bad.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr.trim()).toBe("invalid-configuration");
    expect(issuer.issued).toEqual([]);
  }
});

test("omitted permissions in GitHub response records empty permissions instead of assuming requested rights", async () => {
  issuer.omitPermissions = true;
  const dir = join(cwd, crypto.randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const file = join(dir, "publisher");
  const single = tokenRenewer(cwd, issuer, server.url.href, [
    {
      file,
      repositories: ["sample"],
      permissions: { contents: "write", workflows: "write" },
    },
  ]);
  const ran = await single.renew();
  expectSpawnExit(ran, 0);
  const meta = parseTokenPermissions(
    readFileSync(permissionsFile(file), "utf8"),
  );
  expect(meta?.permissions).toEqual({});
});

test("a token file belongs to one installation", async () => {
  const linked = join(cwd, "linked");
  symlinkSync(dirname(hubFile), linked);
  // The same file, by its name, another spelling and a linked directory.
  for (const second of [
    hubFile,
    `${dirname(hubFile)}/./${basename(hubFile)}`,
    join(linked, basename(hubFile)),
    // Through the link, this leads beside the linked directory's own parent.
    `${linked}/../${basename(dirname(hubFile))}/${basename(hubFile)}`,
  ]) {
    const twice = tokenRenewer(cwd, issuer, server.url.href, {
      installations: [
        ["4711", hubFile],
        ["4712", second],
      ].map(([installationId = "", file = ""]) => ({
        installationId,
        tokens: [
          {
            file,
            repositories: ["sample"],
            permissions: { issues: "read" },
          },
        ],
      })),
    });
    const ran = await twice.renew();
    expectSpawnExit(ran, 1);
    expect(issuer.issued).toEqual([]);
    expect(held(hubFile)?.token).toBe(PERSONAL);
  }
});

test("a failed renewal leaves the token in use, and says when it ends", async () => {
  issuer.refuses = 403;
  const first = await renewer.renew();
  expectSpawnExit(first, 1);
  expect(held(hubFile)).toEqual({ token: PERSONAL });
  expect(existsSync(publisherFile)).toBe(false);

  issuer.refuses = undefined;
  expectSpawnExit(await renewer.renew(), 0);
  const before = readFileSync(hubFile, "utf8");
  for (const refuses of [401, 500]) {
    issuer.refuses = refuses;
    const ran = await renewer.renew();
    expectSpawnExit(ran, 1);
    expectNoSecret(ran);
    expect(readFileSync(hubFile, "utf8")).toBe(before);
    expect(rows(ran.stderr)[0]).toEqual({
      event: "github-token-renewal-failed",
      installationId: "4711",
      file: hubFile,
      reason: `GitHub answered ${refuses}`,
      currentTokenEndsAt: String(held(hubFile)?.endsAt),
    });
    const statusText = readFileSync(`${hubFile}.status.json`, "utf8");
    expectNoSecret({ stdout: statusText, stderr: "" });
    const status = JSON.parse(statusText) as Record<string, unknown>;
    expect(status).toMatchObject({
      ok: false,
      endsAt: String(held(hubFile)?.endsAt),
      reason: `GitHub answered ${refuses}`,
    });
    expect(typeof status.checkedAt).toBe("string");
  }

  issuer.refuses = undefined;
  issuer.forgets = true;
  const without = await renewer.renew();
  expectSpawnExit(without, 1);
  expect(without.stderr).toContain("holds no token with an end");
  expect(readFileSync(hubFile, "utf8")).toBe(before);
  issuer.forgets = false;

  // One file that cannot be replaced keeps no other from being renewed.
  rmSync(hubFile);
  mkdirSync(hubFile);
  const earlier = held(publisherFile)?.token;
  const ran = await renewer.renew();
  expectSpawnExit(ran, 1);
  expect(rows(ran.stderr)).toHaveLength(1);
  expect(held(publisherFile)?.token).not.toBe(earlier);
});

test("the key comes from the unit alone, and a damaged one is not quoted", async () => {
  const outside = await renewer.renew({ env: { CREDENTIALS_DIRECTORY: "" } });
  expectSpawnExit(outside, 1);
  expect(outside.stderr).toContain("Only its systemd unit");
  writeFileSync(renewer.key, issuer.pem.slice(0, 900));
  const damaged = await renewer.renew();
  expectSpawnExit(damaged, 1);
  expect(damaged.stderr).toContain("is no RSA private key");
  expectNoSecret(damaged);
  expect(issuer.issued).toEqual([]);
  expect(held(hubFile)).toEqual({ token: PERSONAL });
});

test("a renewal that is killed anywhere leaves a whole token, and the next one renews", async () => {
  expectSpawnExit(await renewer.renew(), 0);
  // The steps of one replacement, in their order in the program.
  for (const [step, isNew] of [
    ["rmSync", false],
    ["openSync", false],
    ["writeFileSync", false],
    ["fchownSync", false],
    ["fsyncSync", false],
    ["renameSync", false],
    ["closeSync", true],
  ] as const) {
    const before = held(hubFile)?.token;
    const kill = join(cwd, `kill-${step}.js`);
    // It dies before the step, or when the step has written half of the file.
    writeFileSync(
      kill,
      `const fs = require("node:fs");
const { ${step}: step, writeFileSync: write } = fs;
let renamed = false;
const rename = fs.renameSync;
fs.renameSync = (...args) => { rename(...args); renamed = true; };
fs.${step} = (...args) => {
  const isMeant = ${
    step === "openSync"
      ? 'String(args[0]).endsWith(".next")'
      : step === "closeSync"
        ? "renamed"
        : "true"
  };
  if (!isMeant) return step(...args);
  if (${step === "writeFileSync"}) write(args[0], args[1].slice(0, 9));
  process.kill(process.pid, "SIGKILL");
};
`,
    );
    const killed = await renewer.renew({ preloads: [kill] });
    expect(killed.signalCode).toBe("SIGKILL");
    const left = held(hubFile);
    expect(left?.endsAt).toBeDefined();
    expect(issuer.isLive(left?.token ?? "")).toBe(true);
    expect(left?.token === before).toBe(!isNew);

    const next = await renewer.renew();
    expectSpawnExit(next, 0);
    expect(held(hubFile)?.token).not.toBe(left?.token);
    expect(existsSync(`${hubFile}.next`)).toBe(false);
  }

  // It dies when GitHub has made the token and not said so.
  const before = held(hubFile)?.token;
  const asked = Promise.withResolvers<void>();
  const answers = Promise.withResolvers<void>();
  issuer.made = () => {
    asked.resolve();
    return answers.promise;
  };
  const kill = join(cwd, "kill-soon.js");
  writeFileSync(
    kill,
    'setTimeout(() => process.kill(process.pid, "SIGKILL"), 1_500);',
  );
  const running = renewer.renew({ preloads: [kill] });
  await asked.promise;
  expect((await running).signalCode).toBe("SIGKILL");
  answers.resolve();
  expect(held(hubFile)?.token).toBe(before);
  issuer.made = () => undefined;
  expectSpawnExit(await renewer.renew(), 0);
}, 60_000);

test("two renewals at once take turns, so the newest token stays", async () => {
  // The first token to be made is the last to arrive.
  issuer.made = () => Bun.sleep(issuer.issued.length === 1 ? 2_000 : 0);
  for (const ran of await Promise.all([renewer.renew(), renewer.renew()]))
    expectSpawnExit(ran, 0);
  const newest = (contents: string) =>
    issuer.issued.findLast(({ asked }) =>
      JSON.stringify(asked).includes(`"contents":"${contents}"`),
    )?.token;
  expect(issuer.issued).toHaveLength(4);
  expect(held(hubFile)?.token).toBe(newest("read") ?? "");
  expect(held(publisherFile)?.token).toBe(newest("write") ?? "");
}, 30_000);

test("a configuration that cannot be used is refused by its name alone", async () => {
  const config = JSON.parse(readFileSync(renewer.config, "utf8"));
  const [token] = config.tokens;
  for (const wrong of [
    { ...config, key: issuer.pem },
    { ...config, tokens: [] },
    { ...config, tokens: [token, token] },
    { ...config, tokens: [{ ...token, permissions: {} }] },
    { ...config, tokens: [{ ...token, permissions: { contents: "admin" } }] },
    { ...config, installationId: "../4711" },
  ]) {
    writeFileSync(renewer.config, JSON.stringify(wrong));
    const ran = await renewer.renew();
    expectSpawnExit(ran, 1);
    expect(ran.stderr).toBe("invalid-configuration\n");
  }
  expect(issuer.issued).toEqual([]);
});
