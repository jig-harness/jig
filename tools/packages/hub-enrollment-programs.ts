// Scope: the two installed programs of a host's enrollment, each in its own
// directory: the dispatcher on the host and the Hub's administration commands
// on the server. Neither directory holds anything of the other. The viewer
// commands need only the server's.
import { expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";

/** A child's output as lines, read as they arrive. */
async function* lines(output: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of output) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = parts.pop() ?? "";
    yield* parts;
  }
}

const LABEL = "runner \u009b31m\u202e\u{e0041}";

export function enrollmentPrograms(
  cwd: string,
  env: Record<string, string>,
  hub: { instanceId: string; hubUrl: string; hubKeyFingerprint: string },
) {
  const command = (program: string, args: string[]) => [
    process.execPath,
    "--no-install",
    "--no-env-file",
    `${program}/main.js`,
    ...args,
  ];
  const hostArguments = ["--instance", hub.instanceId, "--state", "state"];

  async function run(program: string, args: string[], code = 0) {
    const child = Bun.spawn(command(program, args), {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 20_000,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      child.stdout.text(),
      child.stderr.text(),
      child.exited,
    ]);
    expectSpawnExit({ exitCode, stdout, stderr }, code, args.join(" "));
    expect(stdout + stderr).not.toMatch(/PRIVATE KEY|credentialSecret/);
    // What another machine named must not steer the administrator's terminal.
    expect((stdout + stderr).trimEnd()).not.toMatch(
      /[\p{Cc}\p{Cf}\u2028\u2029]/u,
    );
    return code === 0 ? JSON.parse(stdout.trim()) : stderr.trim();
  }

  const administer = (args: string[], code?: number) =>
    run("hub", [args[0] ?? "", "config.json", ...args.slice(1)], code);
  const host = (name: string, args: string[] = [], code?: number) =>
    run("dispatcher", [name, ...hostArguments, ...args], code);

  /** Join as a person does it: read the host's screen, approve on the server. */
  async function join_() {
    writeFileSync(
      join(cwd, "scope.json"),
      JSON.stringify({ repositories: ["sample/widgets"], queues: ["default"] }),
    );
    const child = Bun.spawn(
      command("dispatcher", [
        "join",
        ...hostArguments,
        "--hub",
        hub.hubUrl,
        "--fingerprint",
        hub.hubKeyFingerprint,
        "--label",
        LABEL,
        "--scope",
        "scope.json",
      ]),
      { cwd, env, stdout: "pipe", stderr: "pipe", timeout: 30_000 },
    );
    const errors = child.stderr.text();
    const output = lines(child.stdout);
    const shown = await within(output.next(), 15_000);
    if (!shown?.value) throw new HubFixtureError(await errors);
    const notice = JSON.parse(shown.value);
    expect(await administer(["joins"])).toMatchObject([
      { userCode: notice.userCode, status: "pending" },
    ]);
    const approve = (keyFingerprint: string, code?: number) =>
      administer(
        [
          "approve",
          notice.userCode,
          "--key-fingerprint",
          keyFingerprint,
          "--encryption-key-fingerprint",
          notice.encryptionKeyFingerprint,
          "--owner-eligible",
        ],
        code,
      );
    expect(await approve(notice.encryptionKeyFingerprint, 1)).toBe(
      "invalid-request: the fingerprints do not match (attempt 1)",
    );
    const approved = await approve(notice.keyFingerprint);
    expect(approved).toMatchObject({ status: "approved" });
    const joined = JSON.parse(String((await output.next()).value));
    const exitCode = await child.exited;
    expectSpawnExit({ exitCode, stdout: "", stderr: await errors }, 0, "join");
    expect(joined).toMatchObject({
      hostId: approved.hostId,
      grantRevision: 1,
    });
    return joined as { hostId: string };
  }

  /** The whole life of one enrollment, through the installed programs alone. */
  async function walk() {
    const { hostId } = await join_();
    expect(await host("status")).toMatchObject({ hostId, grantRevision: 1 });
    expect(await host("restart")).toMatchObject({ grantRevision: 2 });
    expect(await administer(["hosts"])).toMatchObject([
      { hostId, label: LABEL, status: "active", grantRevision: 2 },
    ]);
    expect(await administer(["revoke", "host", hostId])).toMatchObject({
      hostId,
      alreadyRevoked: false,
    });
    expect(await host("status", [], 1)).toStartWith("credential-revoked:");
    expect(await host("leave")).toMatchObject({ hostId, alreadyRevoked: true });
    expect(await host("status", [], 1)).toStartWith("not-enrolled:");
  }

  /** Allow a person, give them a token, and end both through the commands. */
  async function walkViewer(feedUrl: string) {
    writeFileSync(
      join(cwd, "viewer.json"),
      JSON.stringify({
        capabilities: ["work.read"],
        repositories: ["sample/widgets"],
      }),
    );
    const viewer = "front:alice@example.com";
    const allow = ["allow", viewer, "--scope"];
    // A host's scope names no capability, so it grants a viewer nothing.
    expect(await administer([...allow, "scope.json"], 1)).toStartWith(
      "invalid-request: invalid scope",
    );
    expect(await administer([...allow, "viewer.json"])).toMatchObject({
      grantRevision: 1,
      status: "active",
    });
    const token = ["token", viewer, "--class", "human-cli"];
    const { token: secret, tokenId } = await administer(token);
    const hello = async () => {
      const response = await fetch(`${feedUrl}/feed/hello`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          kind: "viewer.hello",
          v: 1,
          id: "hello",
          payload: { clientKind: "cli", protocolVersions: [1] },
        }),
      });
      return response.status;
    };
    expect(await hello()).toBe(200);
    expect(await administer(["viewers"])).toMatchObject([
      { status: "active", tokens: [{ tokenId }] },
    ]);
    expect(await administer(["revoke", "token", tokenId])).toMatchObject({
      alreadyRevoked: false,
    });
    expect(await hello()).toBe(401);
    expect(await administer(["revoke", "viewer", viewer])).toMatchObject({
      grantRevision: 2,
      status: "revoked",
    });
    expect(await administer(token, 1)).toStartWith("outside-scope:");
  }
  return { administer, host, join: join_, walk, walkViewer };
}
