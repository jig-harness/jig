// Scope: the two installed programs of a host's enrollment, each in its own
// directory: the dispatcher on the host and the Hub's administration commands
// on the server. Neither directory holds anything of the other. The viewer
// commands need only the server's.
import { expect } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HostScope } from "../../packages/protocol/src/contract/entry.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { waitForProgramOutput } from "./hub-program-output.ts";
import { HubFixtureError } from "./hub-server-data.ts";

/** What a host asks for when it joins. */
export interface JoinAs {
  readonly role: "dispatcher" | "integration";
  readonly label: string;
  readonly scope: HostScope;
  readonly slots?: number;
  /** Whose machine it is. Left out, it is one person's. */
  readonly kind?: "personal" | "shared";
}

const LABEL = "runner \u009b31m\u202e\u{e0041}";
const SETTLED_LABEL = "runner 31m";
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

const VIEWER = "front:alice@example.com";

/** Loaded only into `dispatcher join`. Once the test's own approval succeeds
 * and writes `JIG_TEST_JOIN_APPROVED`, the join's 3-second poll sleep wakes
 * without sitting out the rest of the interval. Before approval it still waits
 * cleanly, and an abort signal still ends the sleep at once. */
const JOIN_POLL_PRELOAD = `
const { existsSync } = require("node:fs");
const timers = require("node:timers/promises");
const original = timers.setTimeout;
const wakeFile = process.env.JIG_TEST_JOIN_APPROVED;
timers.setTimeout = async (ms, value, options) => {
  if (!wakeFile || !(ms >= 1000)) return original(ms, value, options);
  if (options?.signal?.aborted) return original(0, value, options);
  const end = performance.now() + ms;
  while (performance.now() < end) {
    if (existsSync(wakeFile)) {
      if (options?.signal?.aborted) return original(0, value, options);
      return value;
    }
    await original(Math.min(25, Math.max(1, end - performance.now())), undefined, options);
  }
  return value;
};
`;

/** How many joins a host starts while the Hub refuses them for its request
 * deadline. A stalled runner can hold a request past that deadline; the join
 * program then ends, and only a new join gets the host its credential. */
const JOIN_TRIES = 3;

/** Whether a join ended because a request passed the Hub's deadline, or left
 * open whether the Hub enrolled the host. */
const passedDeadline = (error: unknown): error is HubFixtureError =>
  error instanceof HubFixtureError &&
  /\nstderr: (?:deadline-passed|join-uncertain):/.test(error.message);

/** Hosts a redeem may have enrolled after the Hub's request deadline had
 * passed, by the directory of the Hub's administration commands: every
 * `enrollmentPrograms` against one Hub shares that directory. Their join
 * program never got the credential, so the fixture revokes them. */
const leftBehindByHub = new Map<string, Set<string>>();

export function enrollmentPrograms(
  cwd: string,
  env: Record<string, string>,
  preload: readonly string[],
  hub: { instanceId: string; hubUrl: string; hubKeyFingerprint: string },
  repository = "sample/widgets",
  state = "state",
) {
  const command = (program: string, args: string[]) => [
    process.execPath,
    "--no-install",
    "--no-env-file",
    ...preload,
    `${program}/main.js`,
    ...args,
  ];
  const runner: JoinAs = {
    role: "dispatcher",
    label: LABEL,
    scope: { repositories: [repository], queues: ["default"] },
  };
  const hostArguments = ["--instance", hub.instanceId, "--state", state];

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
    // Only a give-back that waits says more than one line.
    const linesOf = (shown: string) =>
      args[0] === "give-back" ? shown.split("\n") : [shown];
    for (const shown of [stdout, stderr])
      for (const line of linesOf(shown.trimEnd()))
        expect(line).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
    return code === 0 ? JSON.parse(stdout.trim()) : stderr.trim();
  }

  const leftBehind = leftBehindByHub.get(cwd) ?? new Set<string>();
  leftBehindByHub.set(cwd, leftBehind);
  const run_ = (args: string[], code?: number) =>
    run("hub", [args[0] ?? "", "config.json", ...args.slice(1)], code);
  async function administer(args: string[], code?: number) {
    if (args[0] !== "hosts" || code || !leftBehind.size)
      return await run_(args, code);
    return (await revokeLeftBehind()).filter(
      ({ hostId }) => !leftBehind.has(hostId),
    );
  }
  const host = (name: string, args: string[] = [], code?: number) =>
    run("dispatcher", [name, ...hostArguments, ...args], code);

  const joinArguments = ({ role, label, slots = 1, kind }: JoinAs) => [
    "--hub",
    hub.hubUrl,
    "--fingerprint",
    hub.hubKeyFingerprint,
    "--role",
    role,
    "--label",
    label,
    "--scope",
    "scope.json",
    "--slots",
    String(slots),
    ...(kind ? ["--kind", kind] : []),
  ];
  const writeScope = (scope: HostScope) =>
    writeFileSync(join(cwd, "scope.json"), JSON.stringify(scope));

  const writeViewer = () =>
    writeFileSync(
      join(cwd, "viewer.json"),
      JSON.stringify({
        capabilities: ["work.read"],
        repositories: ["sample/widgets"],
      }),
    );

  /** Join as a person does it: read the host's screen, approve on the server.
   * A join the Hub refused for its request deadline is started again. */
  async function join_(as = runner) {
    const passed: string[] = [];
    for (;;) {
      let approved: string | undefined;
      try {
        return await joinOnce(as, passed.length, (hostId) => {
          approved = hostId;
        });
      } catch (error) {
        if (!passedDeadline(error)) throw error;
        passed.push(error.message);
        if (approved) {
          leftBehind.add(approved);
          await revokeLeftBehind();
        }
        if (passed.length === JOIN_TRIES)
          throw new HubFixtureError(
            `the Hub's request deadline passed on ${JOIN_TRIES} joins\n${passed.join("\n")}`,
          );
      }
    }
  }

  /** The Hub can enroll a host and still answer its redeem with the deadline,
   * even after the next request: the redeem runs on past its answer. No
   * credential reached that host, so whenever the hosts are listed, a left
   * behind one the Hub shows active is revoked. Returns the listing. */
  async function revokeLeftBehind() {
    const hosts = (await run_(["hosts"])) as {
      hostId: string;
      status: string;
    }[];
    for (const { hostId, status } of hosts)
      if (leftBehind.has(hostId) && status !== "revoked")
        expect(await run_(["revoke", "host", hostId])).toMatchObject({
          hostId,
          alreadyRevoked: false,
        });
    return hosts;
  }

  /** One join; `earlier` joins passed the deadline and may still be open.
   * `onApproved` learns the host the approval named. */
  async function joinOnce(
    as: JoinAs,
    earlier: number,
    onApproved: (hostId: string) => void,
  ) {
    writeScope(as.scope);
    const joinId = crypto.randomUUID();
    const joinPreload = join(cwd, `join-poll-${joinId}.js`);
    writeFileSync(joinPreload, JOIN_POLL_PRELOAD);
    const approvedFile = join(cwd, `join-approved-${joinId}`);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        ...preload,
        "--preload",
        joinPreload,
        "dispatcher/main.js",
        "join",
        ...hostArguments,
        ...joinArguments(as),
      ],
      {
        cwd,
        env: { ...env, JIG_TEST_JOIN_APPROVED: approvedFile },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const errors = child.stderr.text();
    const output = lines(child.stdout);
    const next = async () => {
      const shown = await output.next();
      return shown.done ? undefined : shown.value;
    };
    try {
      const shown = await waitForProgramOutput(
        child,
        next(),
        errors,
        "dispatcher join before notice",
        15_000,
      );
      const notice = JSON.parse(shown);
      const open = await administer(["joins"]);
      const pending = {
        userCode: notice.userCode,
        label: as.label,
        status: "pending",
      };
      if (earlier === 0) expect(open).toMatchObject([pending]);
      else expect(open).toContainEqual(expect.objectContaining(pending));
      const approve = (keyFingerprint: string, code?: number) =>
        administer(
          [
            "approve",
            notice.userCode,
            "--key-fingerprint",
            keyFingerprint,
            "--encryption-key-fingerprint",
            notice.encryptionKeyFingerprint,
            ...(as.role === "dispatcher" ? ["--owner-eligible"] : []),
          ],
          code,
        );
      expect(await approve(notice.encryptionKeyFingerprint, 1)).toBe(
        "invalid-request: the fingerprints do not match (attempt 1)",
      );
      const approved = await approve(notice.keyFingerprint);
      expect(approved).toMatchObject({ status: "approved" });
      onApproved(approved.hostId);
      writeFileSync(approvedFile, "");
      const joined = JSON.parse(
        await waitForProgramOutput(
          child,
          next(),
          errors,
          "dispatcher join before approval result",
        ),
      );
      const exitCode = await child.exited;
      expectSpawnExit(
        { exitCode, stdout: "", stderr: await errors },
        0,
        "join",
      );
      expect(joined).toMatchObject({
        hostId: approved.hostId,
        grantRevision: 1,
      });
      return joined as { hostId: string };
    } finally {
      rmSync(approvedFile, { force: true });
      rmSync(joinPreload, { force: true });
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
      await errors;
    }
  }

  /** Change what an enrolled host may do, as the administrator does it. */
  const grant = (hostId: string, scope: HostScope) => {
    writeScope(scope);
    return administer(["grant", hostId, "--scope", "scope.json"]);
  };

  /** The whole life of one enrollment, through the installed programs alone. */
  async function walk() {
    const { hostId } = await join_();
    expect(await host("status")).toMatchObject({ hostId, grantRevision: 1 });
    expect(await host("restart")).toMatchObject({ grantRevision: 2 });
    expect(await administer(["hosts"])).toMatchObject([
      { hostId, label: SETTLED_LABEL, status: "active", grantRevision: 2 },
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
    writeViewer();
    const allow = ["allow", VIEWER, "--scope"];
    // A host's scope names no capability, so it grants a viewer nothing.
    expect(await administer([...allow, "scope.json"], 1)).toStartWith(
      "invalid-request: invalid scope",
    );
    expect(await administer([...allow, "viewer.json"])).toMatchObject({
      grantRevision: 1,
      status: "active",
    });
    const token = ["token", VIEWER, "--class", "human-cli"];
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
    expect(await administer(["revoke", "viewer", VIEWER])).toMatchObject({
      grantRevision: 2,
      status: "revoked",
    });
    expect(await administer(token, 1)).toStartWith("outside-scope:");
  }
  const allowViewer = () => {
    writeViewer();
    return administer(["allow", VIEWER, "--scope", "viewer.json"]);
  };
  /** The first line a host's join prints when the Hub refuses it. */
  const refusedJoin = () => {
    writeScope(runner.scope);
    return host("join", joinArguments(runner), 1);
  };
  /** While the Hub admits nothing new, its administrator reads and revokes. */
  async function refusedGrants() {
    writeScope(runner.scope);
    writeViewer();
    const digest = `sha256:${"0".repeat(64)}`;
    for (const command of [
      [
        "approve",
        "ABCD2345",
        "--key-fingerprint",
        digest,
        "--encryption-key-fingerprint",
        digest,
      ],
      ["grant", "absent", "--scope", "scope.json"],
      ["allow", VIEWER, "--scope", "viewer.json"],
      ["token", VIEWER, "--class", "human-cli"],
    ])
      expect(await administer(command, 1)).toMatch(
        /^quarantine-active: nothing new is admitted until \d{4}-\d\d-\d\dT/,
      );
    for (const command of ["joins", "hosts", "viewers"])
      expect(await administer([command])).toBeArray();
    for (const target of [
      ["host", "absent"],
      ["viewer", "front:nobody"],
      ["token", "absent"],
    ])
      expect(await administer(["revoke", ...target], 1)).toStartWith(
        "not-found:",
      );
  }
  return {
    administer,
    grant,
    host,
    join: join_,
    refusedJoin,
    refusedGrants,
    allowViewer,
    walk,
    walkViewer,
    enrollmentFile: join(cwd, state, `${hub.instanceId}.json`),
  };
}
