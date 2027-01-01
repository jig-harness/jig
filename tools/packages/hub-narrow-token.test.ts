// Scope: the administrator's `token` command as a program of its own, which
// asks for a narrow token. The running Hub may be of an earlier version, which
// makes a wide one, or stop between two questions. Whatever it answers, nobody
// is shown a token that may do more than was asked for.
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Administration } from "../../packages/hub/src/identity/index.ts";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
import { askForToken } from "../../packages/hub/src/program/narrow-token.ts";
import {
  enrollmentScratch,
  openHub,
  type Scratch,
} from "./hub-enrollment-fixture.ts";
import {
  bearer,
  browser,
  hello,
  refreshOf,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";

const MAIN = join(import.meta.dirname, "../../packages/hub/src/main.ts");
const WIDGETS = "sample/widgets";
const SECRETS = "sample/secrets";
const HELD = ["work.operate", "work.read"];
const NARROW = ["--capability", "work.read", "--repository", WIDGETS];

/** The Hub's own configuration, which the command finds the Hub by. */
function configure({ directory }: Scratch, databasePath: string) {
  const at = (name: string) => join(directory, name);
  const signer = generateKeyPairSync("ed25519").privateKey;
  writeFileSync(at("signer"), signer.export({ type: "pkcs8", format: "pem" }));
  const digest = "a".repeat(64);
  const address = { hostname: "127.0.0.1", port: 0 };
  writeFileSync(
    at("hub.json"),
    JSON.stringify({
      instanceId: "hub",
      generation: 1,
      databasePath,
      signingKeyFile: at("signer"),
      recoveryLogPath: at("log"),
      authMode: "hub",
      dashboardOrigin: "https://hub.example.test",
      listeners: {
        webhooks: address,
        host: address,
        feed: address,
        auth: address,
      },
      shutdownMs: 1_000,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      compatiblePackageDigests: [],
      expectedRelayDigest: digest,
      relayPath: directory,
    }),
  );
  return at("hub.json");
}

/** A Hub whose administration answers as `change` has it, and the command. */
async function openCommand(
  scratch: Scratch,
  change: (own: Administration) => Partial<Administration> = () => ({}),
) {
  const hub = await openHub(scratch, "hub");
  const viewer = terms.viewer;
  await hub.admin.allowViewer({ ...terms, repositories: [WIDGETS, SECRETS] });
  const made: Awaited<ReturnType<Administration["issueToken"]>>[] = [];
  const own: Administration = {
    ...hub.admin,
    async issueToken(request) {
      const token = await hub.admin.issueToken(request);
      made.push(token);
      return token;
    },
  };
  const { databasePath } = hub.config;
  const channel = await openAdministration(
    { databasePath, instanceId: "hub", fenceToken: 1 },
    { ...own, ...change(own) },
    () => undefined,
  );
  const file = configure(scratch, databasePath);
  async function run(...args: string[]) {
    const child = Bun.spawn(
      [process.execPath, "--no-env-file", MAIN, ...args],
      { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    const [out, err, code] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    return { out, err, code };
  }
  return {
    hub,
    made,
    channel,
    token: (...narrowed: string[]) =>
      run("token", file, viewer, "--class", "human-cli", ...narrowed),
    revoke: (tokenId: string) => run("revoke", file, "token", tokenId),
    async [Symbol.asyncDispose]() {
      await channel[Symbol.asyncDispose]();
      await hub[Symbol.asyncDispose]();
    },
  };
}

/** What a Hub does that knows neither option, as before they were added. */
const earlier = (own: Administration): Partial<Administration> => ({
  issueToken: ({ capabilities: _c, repositories: _r, ...known }) =>
    own.issueToken(known),
  viewers: () =>
    own.viewers().map((viewer) => ({
      ...viewer,
      tokens: viewer.tokens.map(
        ({ capabilities: _c, repositories: _r, ...known }) => known,
      ),
    })) as unknown as ReturnType<Administration["viewers"]>,
});

type Opened = Awaited<ReturnType<typeof openCommand>>;

/** The command failed, and neither stream has the secret of what was made. */
function expectKept(
  { made }: Opened,
  { out, err, code }: Awaited<ReturnType<Opened["token"]>>,
  holds: readonly string[] = HELD,
) {
  const [wide] = made;
  expect(made).toHaveLength(1);
  if (!wide) throw new Error("no token was made");
  expect<readonly string[]>(wide.capabilities).toEqual(holds);
  expect({ out, code }).toEqual({ out: "", code: 1 });
  expect(err).toStartWith("token-not-narrow: ");
  expect(err).toContain(wide.tokenId);
  expect(err).not.toContain(wide.token);
  return wide;
}

test("the command narrows a token by each of its options", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCommand(scratch);
  for (const [options, capabilities, repositories] of [
    [NARROW, ["work.read"], [WIDGETS]],
    [["--capability", "work.read"], ["work.read"], [SECRETS, WIDGETS]],
    [["--repository", WIDGETS], HELD, [WIDGETS]],
    [[], HELD, [SECRETS, WIDGETS]],
  ] as const) {
    const { out, err, code } = await scene.token(...options);
    expect({ err, code }).toEqual({ err: "", code: 0 });
    const printed = JSON.parse(out);
    expect(printed).toMatchObject({ capabilities, repositories });
    const { payload } = await hello(scene.hub, bearer(printed.token), "cli");
    expect(payload).toMatchObject({ capabilities });
  }
}, 60_000);

test("a wide token of a Hub from before is ended and never shown", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openCommand(scratch, earlier);
  for (const options of [
    NARROW,
    ["--capability", "work.read"],
    ["--repository", WIDGETS],
  ]) {
    const { err, ...rest } = await scene.token(...options);
    const wide = expectKept(scene, { err, ...rest });
    expect(err).toContain("is ended");
    expect(err).not.toContain("NOT ENDED");
    expect(await hello(scene.hub, bearer(wide.token), "cli")).toEqual(
      refused(401, "token-revoked"),
    );
    // It cannot be renewed either, by the person it was made for.
    const page = await browser(scene.hub);
    const renewed = refreshOf(wide.tokenId, `renew-${wide.tokenId}`);
    expect(await tokens(scene.hub, page, "refresh", renewed)).toEqual(
      refused(401, "token-revoked"),
    );
    scene.made.length = 0;
  }
  // Who asks for nothing narrow gets what they got before.
  const plain = await scene.token();
  expect(plain.code).toBe(0);
  expect(JSON.parse(plain.out).capabilities).toEqual(HELD);
}, 60_000);

test("a wide token that cannot be ended is named, and ends by hand", async () => {
  using scratch = enrollmentScratch();
  let refusals = 1;
  await using scene = await openCommand(scratch, (own) => ({
    ...earlier(own),
    revokeToken(request) {
      refusals -= 1;
      if (refusals >= 0) throw new Error("the disk is full");
      return own.revokeToken(request);
    },
  }));
  const said = await scene.token(...NARROW);
  const wide = expectKept(scene, said);
  expect(said.err).toContain(`TOKEN ${wide.tokenId} IS NOT ENDED`);
  expect(said.err).toContain(`revoke <configuration> token ${wide.tokenId}`);
  expect((await scene.revoke(wide.tokenId)).code).toBe(0);
  expect(await hello(scene.hub, bearer(wide.token), "cli")).toEqual(
    refused(401, "token-revoked"),
  );
}, 60_000);

test.each([
  // Before it ends a wide token, and before it lists a narrow one.
  ["revokeToken", earlier, HELD],
  ["viewers", () => ({}), ["work.read"]],
] as const)(
  "a Hub that stops at %s leaves the token named and not shown",
  async (at, change, holds) => {
    using scratch = enrollmentScratch();
    let stop: (() => void) | undefined;
    await using scene = await openCommand(scratch, (own) => ({
      ...change(own),
      [at]() {
        stop?.();
        return Promise.withResolvers<never>().promise;
      },
    }));
    stop = () => void scene.channel[Symbol.asyncDispose]();
    const said = await scene.token(...NARROW);
    const { tokenId } = expectKept(scene, said, holds);
    expect(said.err).toContain(`TOKEN ${tokenId} IS NOT ENDED`);
  },
  60_000,
);

test("only a token that both the answer and the Hub's list show as narrow is handed out", async () => {
  const asked = { capabilities: ["work.read"], repositories: [WIDGETS] };
  const message = { command: "token", ...asked };
  const wide = { capabilities: HELD, repositories: [WIDGETS] };
  const tokenId = "1".repeat(32);
  const ended = { tokenId, revokedAtMs: 1 };
  async function answered(
    made: object,
    tokens: unknown,
    revoked: object = ended,
  ) {
    const said: string[] = [];
    const answer = await askForToken(async (question) => {
      const { command } = question as { command: string };
      said.push(command);
      if (command === "token") return { ok: true, value: made };
      return {
        ok: true,
        value: command === "viewers" ? [{ tokens }] : revoked,
      };
    }, message);
    return { said, answer };
  }
  const narrow = { tokenId, token: "never-shown", ...asked };
  const wideToken = { ...narrow, ...wide };
  const listed = [
    { tokenId: "2".repeat(32), ...wide },
    { tokenId, ...asked },
  ];
  expect((await answered(narrow, listed)).answer).toEqual({
    ok: true,
    value: narrow,
  });
  for (const [made, tokens] of [
    [{ ...narrow, ...wide }, listed],
    [{ ...narrow, repositories: [WIDGETS, SECRETS] }, listed],
    [{ ...narrow, capabilities: undefined }, listed],
    [{ ...narrow, capabilities: "work.read" }, listed],
    [narrow, [{ tokenId, ...wide }]],
    [narrow, [{ tokenId }]],
    [narrow, []],
    [narrow, undefined],
  ] as const) {
    const { said, answer } = await answered(made, tokens);
    expect(said.at(-1)).toBe("revoke-token");
    expect(answer).toMatchObject({ ok: false, code: "token-not-narrow" });
    expect(JSON.stringify(answer)).not.toContain("never-shown");
    expect(JSON.stringify(answer)).toContain(`Token ${tokenId} is ended`);
  }
  // A question that fails in any way still ends the token, or names it.
  for (const failing of ["viewers", "revoke-token"]) {
    const answer = await askForToken(async (question) => {
      const { command } = question as { command: string };
      if (command === failing) throw new TypeError("never-shown either");
      if (command === "token")
        return { ok: true, value: failing === "viewers" ? narrow : wideToken };
      return { ok: true, value: ended };
    }, message);
    expect(answer).toMatchObject({ ok: false, code: "token-not-narrow" });
    expect(JSON.stringify(answer)).not.toContain("never-shown");
    expect(JSON.stringify(answer)).toContain(
      failing === "viewers"
        ? `Token ${tokenId} is ended`
        : `TOKEN ${tokenId} IS NOT ENDED`,
    );
  }
  // Ended is what names this token and a time.
  for (const revoked of [
    {},
    { tokenId },
    { tokenId: "2".repeat(32), revokedAtMs: 1 },
  ])
    expect(await answered(narrow, [], revoked)).toMatchObject({
      answer: { reason: expect.stringContaining("IS NOT ENDED") },
    });
  expect(await answered({ token: "never-shown" }, listed)).toMatchObject({
    said: ["token"],
    answer: { reason: expect.stringMatching(/^TOKEN NOT ENDED/) },
  });
});
