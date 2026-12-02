import { expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExited } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  generateIdentity,
  importRecipient,
  openIdentity,
  sealCredentials,
} from "../../core/host-crypto.ts";
import { NONCE_HEADER } from "../../core/host-wire.ts";

const enrollment = new URL("../enrollment.ts", import.meta.url).href;
const issued = {
  host: "a".repeat(32),
  credential: "b".repeat(43),
  watchCredential: "c".repeat(43),
  expiresAt: Date.now() + 86_400_000,
};

test("a host redeems a signed grant and keeps its credentials in a private file", async () => {
  const identity = await openIdentity(await generateIdentity());
  const code = "ABCDEFGH";
  const pollToken = "p".repeat(43);
  const grant = await identity.signGrant({ code });
  let key = "";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      let value: unknown;
      switch (new URL(request.url).pathname) {
        case "/v1/join":
          key = String(body.publicKey);
          value = {
            code,
            pollToken,
            fingerprint: identity.fingerprint,
            expiresAt: Date.now() + 30_000,
          };
          break;
        case "/v1/join-status":
          expect(body.pollToken).toBe(pollToken);
          value = { grant };
          break;
        case "/v1/join-redeem": {
          expect(body).toEqual({ grant, publicKey: key });
          const recipient = await importRecipient(key);
          if (recipient === null)
            throw new Error("invalid recipient in join request");
          value = await sealCredentials(recipient, issued);
          break;
        }
        default:
          return new Response(null, { status: 404 });
      }
      const nonce = request.headers.get(NONCE_HEADER) ?? "";
      const result = await identity.signAnswer(nonce, {
        status: 200,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });
      return new Response(result.body, {
        status: result.status,
        headers: result.headers,
      });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-enrollment-"));
  const machine = join(dir, "dispatch.yaml");
  const config = join(dir, "bunfig.toml");
  const credentials = join(
    dir,
    ".local",
    "state",
    "jig",
    "dispatch",
    "hub",
    "credentials.json",
  );
  const url = server.url.origin;
  const original =
    "# Machine settings\nrepositories: []\ninterval: 1m # Sweep pace\n";
  const run = (expression: string) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        "-e",
        `import {joinHub,leaveHub} from ${JSON.stringify(enrollment)}; process.exit(await (${expression}));`,
      ],
      {
        env: { ...process.env, HOME: dir, JIG_HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
      },
    );
  try {
    writeFileSync(machine, original);
    writeFileSync(config, "");
    const joined = run(
      `joinHub(${JSON.stringify(url)},${JSON.stringify(identity.fingerprint)})`,
    );
    await expectSpawnExited(joined, 0);
    const output = await new Response(joined.stdout).text();
    expect(output).toContain(code);
    expect(output).toContain(identity.fingerprint);
    expect(output).not.toContain(issued.credential);
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(credentials, "utf8"))).toMatchObject({
      ...issued,
      url,
      fingerprint: identity.fingerprint,
    });
    let text = readFileSync(machine, "utf8");
    expect(text.startsWith(original)).toBe(true);
    expect(text).toContain(identity.fingerprint);
    expect(text).not.toContain(issued.credential);

    await expectSpawnExited(run("leaveHub()"), 0);
    expect(() => statSync(credentials)).toThrow();
    text = readFileSync(machine, "utf8");
    expect(text).toBe(original);

    const before = "# Machine settings\r\nrepositories: []\r\n\r\n";
    const after = "# Keep the trailing settings\ninterval: 1m # Sweep pace";
    for (const stanza of [
      `hub: # Hub settings\r\n  fingerprint: ${identity.fingerprint}\r\n  url: ${url}\r\n`,
      `"hub": { fingerprint: "${identity.fingerprint}", url: "${url}" }\r\n`,
    ]) {
      writeFileSync(machine, before + stanza + after);
      await expectSpawnExited(run("leaveHub()"), 0);
      expect(readFileSync(machine, "utf8")).toBe(before + after);
    }

    const ambiguous = `{ repositories: [], hub: { fingerprint: "${identity.fingerprint}", url: "${url}" } }`;
    writeFileSync(machine, ambiguous);
    await expectSpawnExited(run("leaveHub()"), 1);
    expect(readFileSync(machine, "utf8")).toBe(ambiguous);

    const terminated =
      "repositories: []\r\n... # end of document\r\n# trailing note";
    writeFileSync(machine, terminated);
    await expectSpawnExited(
      run(
        `joinHub(${JSON.stringify(url)},${JSON.stringify(identity.fingerprint)})`,
      ),
      0,
    );
    const updated = readFileSync(machine, "utf8");
    expect(updated).toContain(
      `\r\nhub: ${JSON.stringify({ url, fingerprint: identity.fingerprint })}\r\n... # end of document\r\n# trailing note`,
    );
    await expectSpawnExited(run("leaveHub()"), 0);
    expect(readFileSync(machine, "utf8")).toBe(terminated);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
