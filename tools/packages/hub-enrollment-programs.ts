// Scope: the two installed programs of a host's enrollment, each in its own
// directory: the dispatcher on the host and the Hub's administration commands
// on the server. Neither directory holds anything of the other.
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

export function enrollmentPrograms(
  cwd: string,
  env: Record<string, string>,
  preload: readonly string[],
  hub: { instanceId: string; hubUrl: string; hubKeyFingerprint: string },
) {
  const command = (program: string, args: string[]) => [
    process.execPath,
    "--no-install",
    "--no-env-file",
    ...preload,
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
    return code === 0 ? JSON.parse(stdout.trim()) : stderr.trim();
  }

  const administer = (args: string[], code?: number) =>
    run("hub", [args[0] ?? "", "config.json", ...args.slice(1)], code);
  const host = (name: string, args: string[] = [], code?: number) =>
    run("dispatcher", [name, ...hostArguments, ...args], code);

  const joinArguments = [
    "--hub",
    hub.hubUrl,
    "--fingerprint",
    hub.hubKeyFingerprint,
    "--label",
    "runner",
    "--scope",
    "scope.json",
  ];
  const writeScope = () =>
    writeFileSync(
      join(cwd, "scope.json"),
      JSON.stringify({ repositories: ["sample/widgets"], queues: ["default"] }),
    );

  /** Join as a person does it: read the host's screen, approve on the server. */
  async function join_() {
    writeScope();
    const child = Bun.spawn(
      command("dispatcher", ["join", ...hostArguments, ...joinArguments]),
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
    const approved = await administer([
      "approve",
      notice.userCode,
      "--key-fingerprint",
      notice.keyFingerprint,
      "--encryption-key-fingerprint",
      notice.encryptionKeyFingerprint,
      "--owner-eligible",
    ]);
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
      { hostId, label: "runner", status: "active", grantRevision: 2 },
    ]);
    expect(await administer(["revoke", "host", hostId])).toMatchObject({
      hostId,
      alreadyRevoked: false,
    });
    expect(await host("status", [], 1)).toStartWith("credential-revoked:");
    expect(await host("leave")).toMatchObject({ hostId, alreadyRevoked: true });
    expect(await host("status", [], 1)).toStartWith("not-enrolled:");
  }
  /** The first line a host's join prints when the Hub refuses it. */
  const refusedJoin = () => {
    writeScope();
    return host("join", joinArguments, 1);
  };
  return { administer, host, join: join_, refusedJoin, walk };
}
