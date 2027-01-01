// Scope: the dispatcher's side of a `jig stdio` session, for the end-to-end
// suite: the attempt's directory with its frozen snapshot, the orders, and a
// process whose frames are written and read one at a time with a deadline.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { ifThere } from "../../../packages/harness/src/proc.ts";
import { swallow } from "../../../plugin/shared/errors.ts";
import { isRecord } from "../../../plugin/shared/guards.ts";
import { processAlive } from "../../../packages/harness/src/shared/orca-workspace/process-start.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { type Home, homeEnv, type Ran, type Suite } from "./suite.ts";

type Fields = Record<string, unknown>;
export interface Message {
  kind: string;
  id: string;
  replyTo?: string;
  meta?: Fields;
  payload: Fields;
}

/** A message as a frame carries it. */
export interface Frame extends Message {
  v: 1;
}

const isMessage = (value: unknown): value is Message =>
  isRecord(value) &&
  typeof value.kind === "string" &&
  typeof value.id === "string" &&
  isRecord(value.payload);

/** The SHA-1 of a git object of kind and body, as its loose file names it. */
function gitObjectSha(kind: string, body: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body]))
    .digest("hex");
}

/** The empty tree object's SHA-1. */
const EMPTY_TREE = gitObjectSha("tree", Buffer.alloc(0));

/** A commit object with the empty tree, the given parents and message. */
function commitOf(
  parents: readonly string[],
  message: string,
): { readonly sha: string; readonly body: Buffer } {
  const body = Buffer.from(
    `tree ${EMPTY_TREE}\n` +
      parents.map((parent) => `parent ${parent}\n`).join("") +
      "author Jig <jig@example> 0 +0000\n" +
      "committer Jig <jig@example> 0 +0000\n" +
      `\n${message}\n`,
    "utf8",
  );
  return { sha: gitObjectSha("commit", body), body };
}

const BASE_COMMIT = commitOf([], "base");
const HEAD_COMMIT = commitOf([BASE_COMMIT.sha], "head");
const MERGE_COMMIT = commitOf([HEAD_COMMIT.sha], "merge");
export const BASE = BASE_COMMIT.sha;
export const HEAD = HEAD_COMMIT.sha;
export const MERGE = MERGE_COMMIT.sha;
const COMMITS = new Map<string, Buffer>([
  [BASE, BASE_COMMIT.body],
  [HEAD, HEAD_COMMIT.body],
  [MERGE, MERGE_COMMIT.body],
]);
const WAIT_MS = 20_000;

/** A frame of `kind`. */
export const message = (kind: string, payload: Fields, id = kind): Frame => ({
  kind,
  v: 1,
  id,
  payload,
});

/** The handshake that expects exactly what is installed in `home`. */
export function handshake(home: Home, managedMode: boolean, edit: Fields = {}) {
  const { harness, manifest } = home.record();
  return message("harness.handshake", {
    expectedManifestDigest: manifest.digest,
    expectedPackageDigest: harness.digest,
    protocolVersion: 1,
    managedMode,
    ...edit,
  });
}

/** One attempt's directory, as a dispatcher lays it out. */
export interface Attempt {
  readonly root: string;
  readonly outputDir: string;
  /** Writes a snapshot and returns how an order or a refresh names it. */
  deliver(name: string, edit?: Fields): Fields;
  /** An order of any kind on the first snapshot, with the fields only that kind has. */
  orderOf(kind: string, own: Fields): Frame;
  /** A conflict order on the first snapshot. */
  order(edit?: Fields, execution?: Fields): Frame;
}

/** A loose object file of `sha` in the repository whose shared directory is `common`. */
function writeLooseObject(
  common: string,
  sha: string,
  kind: string,
  body: Buffer,
): void {
  const dir = join(common, "objects", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, sha.slice(2)),
    deflateSync(Buffer.concat([Buffer.from(`${kind} ${body.length}\0`), body])),
  );
}

/** An empty index file, header and its checksum. */
function emptyIndex(): Buffer {
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "latin1");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(0, 8);
  return Buffer.concat([header, createHash("sha1").update(header).digest()]);
}

/** Binds an attempt's worktree to its source repository and one checked-out commit. */
export function bindCheckout(
  root: string,
  commit: string,
  repo = "acme/app",
  branch = "jig/feat-7",
): void {
  const common = join(root, "git");
  const gitDir = join(common, "worktrees", "w7-a3");
  const workspace = join(root, "worktrees", "w7-a3");
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(dirname(join(common, "refs", "heads", branch)), {
    recursive: true,
  });
  writeLooseObject(common, EMPTY_TREE, "tree", Buffer.alloc(0));
  for (const [sha, body] of COMMITS)
    writeLooseObject(common, sha, "commit", body);
  writeFileSync(join(gitDir, "index"), emptyIndex());
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(
    join(common, "config"),
    `[remote "origin"]\n\turl = https://forge.example/${repo}.git\n`,
  );
  writeFileSync(join(common, "refs", "heads", branch), `${commit}\n`);
  writeFileSync(join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
  writeFileSync(join(workspace, ".git"), `gitdir: ${gitDir}\n`);
}

export function newAttempt(
  suite: Pick<Suite, "scratch">,
  name: string,
): Attempt {
  const root = join(suite.scratch, "attempts", name);
  const outputDir = join(root, "artifacts", "w7-a3");
  mkdirSync(join(root, "snapshots"), { recursive: true });
  mkdirSync(join(root, "worktrees", "w7-a3"), { recursive: true });
  bindCheckout(root, HEAD);
  const deliver = (file: string, edit: Fields = {}): Fields => {
    const body = JSON.stringify({
      snapshotId: "1".repeat(32),
      workId: "w7",
      repo: "acme/app",
      evidenceRevision: 81,
      authorityGeneration: 7,
      observedAtMs: 1_765_900_000_000,
      pr: {
        prNumber: 7,
        branch: "jig/feat-7",
        headSha: HEAD,
        baseSha: BASE,
        mergeableState: "dirty",
      },
      ...edit,
    });
    writeFileSync(join(root, "snapshots", file), body, { mode: 0o444 });
    return {
      mode: "file-ref",
      snapshotDigest: digestOf(body),
      evidenceRevision: edit.evidenceRevision ?? 81,
      snapshotRef: `snapshots/${file}`,
    };
  };
  const first = deliver("first.json");
  /** What every kind of order says. */
  const common = (execution: Fields) => ({
    workId: "w7",
    attempt: 3,
    authorityGeneration: 7,
    repo: "acme/app",
    snapshot: first,
    execution: {
      workspaceRef: "worktrees/w7-a3",
      outputDir: "artifacts/w7-a3",
      procedure: "resolve-conflicts",
      model: "claude-sonnet-5-5",
      effort: "high",
      deadlineAtMs: Temporal.Now.instant().epochMilliseconds + 60_000,
      ...execution,
    },
    publicationMode: "proposal-only",
  });
  const bind = (kind: string, payload: Fields): void => {
    const commit =
      kind === "pickup.execute"
        ? payload.baseSha
        : kind === "followup.execute"
          ? payload.mergeSha
          : typeof payload.headSha === "string"
            ? payload.headSha
            : HEAD;
    if (typeof commit === "string")
      bindCheckout(
        root,
        commit,
        typeof payload.repo === "string" ? payload.repo : "acme/app",
      );
  };
  return {
    root,
    outputDir,
    deliver,
    orderOf: (kind, own) => {
      const payload = { ...common({}), ...own };
      bind(kind, payload);
      return message(kind, payload, "ord-1");
    },
    order: (edit = {}, execution = {}) => {
      const payload = {
        ...common(execution),
        prNumber: 7,
        branch: "jig/feat-7",
        headSha: HEAD,
        baseSha: BASE,
        ...edit,
      };
      bind("conflict.resolve", payload);
      return message("conflict.resolve", payload, "ord-1");
    },
  };
}

/** Claude Code's result, with the tokens of one model. */
export const USAGE_LINE = `${JSON.stringify({
  type: "result",
  modelUsage: {
    "claude-sonnet-5-5": {
      inputTokens: 120,
      outputTokens: 30,
      cacheReadInputTokens: 7,
    },
  },
})}\n`;

/** Codex's last event, with the tokens of its run. */
export const CODEX_USAGE_LINE = `${JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: 120, cached_input_tokens: 7, output_tokens: 30 },
})}\n`;

/** What the suite's agent leaves for a conflict order. */
export const conflictPlan = (edit: Fields = {}): Fields => ({
  files: {
    "changes.patch": "diff --git a/x b/x\n",
    "jig-result.json": JSON.stringify({
      schema: "jig-worker-result/v1",
      summary: "Resolved the conflict.",
      artifacts: [
        { artifactId: "patch-1", kind: "patch", relativePath: "changes.patch" },
      ],
      checksPassed: true,
      ...edit,
    }),
  },
  stdout: `noise on the agent's standard output\n${USAGE_LINE}`,
});

export function planAgent(suite: Suite, plan: Fields): void {
  writeFileSync(join(suite.agentDir, "plan.json"), JSON.stringify(plan));
  writeFileSync(join(suite.agentDir, "log.jsonl"), "");
  suite.model.plan = JSON.stringify(plan);
  suite.model.log.length = 0;
  suite.model.asked.length = 0;
  suite.model.answer = { status: 200, body: {}, headers: {} };
}

/** What a process was started with, or nothing when it is gone or another user's. */
function startedWith(
  pid: string,
  what: "cmdline" | "environ" | "status",
): string {
  try {
    return readFileSync(`/proc/${pid}/${what}`, "latin1");
  } catch (error) {
    swallow(error, "no process, one that has ended since, or another user's");
    return "";
  }
}

const processes = (): string[] =>
  readdirSync("/proc").filter((name) => /^\d+$/.test(name));

/**
 * Every process of an isolated attempt, by this host's own numbers: an agent
 * sees others. They carry an attempt's mark, and the suite's model in their
 * environment or, for Codex, the suite's places in their arguments.
 */
export const isolatedProcesses = (suite: Suite): string[] =>
  processes().filter((pid) => {
    const env = startedWith(pid, "environ");
    return (
      env.includes("JIG_WORKER_ATTEMPT=") &&
      (env.includes(`ANTHROPIC_BASE_URL=${suite.model.url}\0`) ||
        startedWith(pid, "cmdline").includes(suite.scratch))
    );
  });

/** Let the stand-in finish its plan without signalling the surrounding sandbox. */
export function signalIsolatedAgent(suite: Suite): void {
  const [pid] = isolatedAgents(suite);
  if (pid === undefined) throw new Defect("the isolated agent did not start");
  process.kill(pid, "SIGTERM");
}

/** The stand-ins that run now, by this host's own numbers. */
export const isolatedAgents = (suite: Suite): number[] =>
  isolatedProcesses(suite)
    .filter(
      (pid) =>
        startedWith(pid, "cmdline").split("\0")[0] === suite.isolatedAgent,
    )
    .map(Number);

/** Whose child a process is, up to the first process of the host. */
export function ancestorsOf(pid: number): number[] {
  const above: number[] = [];
  for (let at = pid; at > 1; ) {
    at = Number(/^PPid:\t(\d+)$/m.exec(startedWith(String(at), "status"))?.[1]);
    above.push(at);
  }
  return above;
}

/** The namespace of one kind that a process runs in. */
export const namespaceOf = (
  pid: number,
  kind: "mnt" | "net" | "pid" | "user",
): string => readlinkSync(`/proc/${pid}/ns/${kind}`);

/** The host PID of the process that was asked to sleep exactly so long. */
export const sleepingProcess = (sleep: unknown): string | undefined =>
  processes().find((pid) =>
    startedWith(pid, "cmdline").includes(`\0${sleep}\0`),
  );

export const isSleeping = (sleep: unknown): boolean =>
  sleepingProcess(sleep) !== undefined;

/** Give both marked and detached processes time to exit after the harness dies. */
export async function waitForAttemptExit(
  suite: Suite,
  ms: number,
): Promise<void> {
  const slept = agentLog(suite).flatMap(({ sleep }) => sleep ?? []);
  const until = performance.now() + ms;
  while (
    performance.now() < until &&
    (isolatedProcesses(suite).length > 0 || slept.some(isSleeping))
  )
    await Bun.sleep(10);
}

/** What the suite's agent wrote down since it was last planned. */
export const agentLog = (suite: Suite): Fields[] => [
  ...suite.model.log,
  ...fileLog(suite),
];

const fileLog = (suite: Suite): Fields[] =>
  readFileSync(join(suite.agentDir, "log.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      if (!isRecord(entry)) throw new Defect(`not a log entry: ${line}`);
      return entry;
    });

/** Waits for the agent to write down `event`, without a fixed sleep. */
export async function agentEvent(suite: Suite, event: string): Promise<Fields> {
  const until = performance.now() + WAIT_MS;
  for (;;) {
    const found = agentLog(suite).find((entry) => entry.event === event);
    if (found !== undefined) return found;
    if (performance.now() > until)
      throw new Defect(`the agent never wrote down "${event}"`);
    await Bun.sleep(10);
  }
}

/** Whether a process still runs, excluding zombies on Linux. */
export function isAlive(pid: unknown): boolean {
  const processId = typeof pid === "string" ? Number(pid) : pid;
  if (
    typeof processId !== "number" ||
    !Number.isSafeInteger(processId) ||
    processId <= 0
  )
    throw new Defect("expected a positive integer PID");
  if (process.platform !== "linux") return processAlive(processId);
  try {
    const stat = readFileSync(`/proc/${processId}/stat`, "utf8");
    return !/\) [ZX] [^)]*$/.test(stat);
  } catch (error) {
    const code = isRecord(error) ? error.code : undefined;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

/** Whether `name` in `/proc` is a guard that `harness` started. */
function isGuardOf(harness: number, name: string): boolean {
  const stat = readFileSync(`/proc/${name}/stat`, "utf8");
  const parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
  return (
    Number(parent) === harness &&
    readFileSync(`/proc/${name}/cmdline`, "utf8").includes("guard-attempt")
  );
}

/** The guards among the children of `harness`. */
export const guardsOf = (harness: number): number[] =>
  readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .filter((name) => ifThere(() => isGuardOf(harness, name)) === true)
    .map(Number);

/** Stamp refusals in the installed test program, before they enter the pipe. */
export function traceRefusalTime(bundle: string): string {
  const shebang = /^#![^\n]*\n/.exec(bundle)?.[0] ?? "";
  return `${shebang}if (process.env.JIG_TEST_STAMP_REFUSAL === "1") {
  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...args) {
    const sentAtMs = Temporal.Now.instant().epochMilliseconds;
    const written = write.call(this, chunk, ...args);
    if (typeof chunk === "string" && chunk.startsWith("{") &&
        JSON.parse(chunk).kind === "worker.refused") {
      process.stderr.write("test refusal sent at " + sentAtMs + "\\n");
    }
    return written;
  };
}
${bundle.slice(shebang.length)}`;
}

/** A `jig stdio` process, spoken to one frame at a time. */
export class Dispatcher {
  private readonly child;
  private readonly lines: AsyncIterator<string>;
  /** Every line the program wrote to standard output. */
  readonly printed: string[] = [];

  constructor(
    suite: Suite,
    home: Home,
    cwd: string,
    extra: Record<string, string> = {},
  ) {
    this.child = Bun.spawn([home.record().harness.path, "stdio"], {
      cwd,
      env: homeEnv(suite, home.home, extra),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.lines = this.read();
  }

  private async *read(): AsyncGenerator<string> {
    let held = "";
    const decoder = new TextDecoder();
    for await (const chunk of this.child.stdout) {
      held += decoder.decode(chunk, { stream: true });
      for (let at = held.indexOf("\n"); at >= 0; at = held.indexOf("\n")) {
        this.printed.push(held.slice(0, at));
        yield held.slice(0, at);
        held = held.slice(at + 1);
      }
    }
    if (held !== "") this.printed.push(held);
  }

  /** Writes bytes as they are. */
  async raw(bytes: string | Uint8Array): Promise<void> {
    this.child.stdin.write(bytes);
    await this.child.stdin.flush();
  }

  send(frame: unknown): Promise<void> {
    return this.raw(`${JSON.stringify(frame)}\n`);
  }

  /** The code of the next frame, a refusal. */
  async refusal() {
    return (await this.next())?.payload.code;
  }

  /** Sends an order whose retry will go unanswered and checks when it was refused. */
  async expectUnconfirmed(home: Home, attempt: Attempt): Promise<void> {
    await this.send(handshake(home, true));
    assert.equal((await this.next())?.kind, "harness.handshake");
    const deadlineAtMs = Temporal.Now.instant().epochMilliseconds + 9_000;
    await this.send(attempt.order({}, { deadlineAtMs }));
    assert.equal(
      await this.retriedRefusal(deadlineAtMs),
      "dependency-unavailable",
    );
    const result = await this.ended();
    expectSpawnExit(result, 1, "an unconfirmed order");
    const sentAt = /^test refusal sent at (\d+)$/m.exec(result.stderr)?.[1];
    assert.ok(sentAt, "the harness did not record its refusal time");
    assert.ok(
      Number(sentAt) >= deadlineAtMs,
      `the harness refused at ${sentAt} before its deadline ${deadlineAtMs}`,
    );
  }

  /** Reports that evidence is unavailable, then reads a fresh retry and the refusal. */
  private async retriedRefusal(deadlineAtMs: number) {
    const first = await this.next();
    if (first?.kind !== "worker.evidence.refresh")
      throw new Defect(`expected first refresh, got ${first?.kind}`);
    const leftMs = deadlineAtMs - Temporal.Now.instant().epochMilliseconds;
    await this.send({
      ...message("error", {
        code: "rate-limited",
        reason: "Ask later.",
        // Leave the final refresh within its five-second wait.
        retryMs: Math.max(0, leftMs - 3_000),
      }),
      replyTo: first.id,
    });
    const second = await this.next();
    if (second?.kind !== "worker.evidence.refresh" || second.id === first.id)
      throw new Defect("expected a second refresh with a fresh id");
    return this.refusal();
  }

  /** The next frame, or undefined when the program closed its output. */
  async next(waitMs = WAIT_MS): Promise<Message | undefined> {
    const line = await Promise.race([
      this.lines.next(),
      Bun.sleep(waitMs).then(() => {
        throw new Defect("the harness wrote no frame in time");
      }),
    ]);
    if (line.done) return undefined;
    const frame: unknown = JSON.parse(line.value);
    if (!isMessage(frame)) throw new Defect(`not a frame: ${line.value}`);
    return frame;
  }

  get pid(): number {
    return this.child.pid;
  }

  /** Kills the harness by force and waits until it is gone. */
  async killed(): Promise<void> {
    this.child.kill("SIGKILL");
    await this.child.exited;
  }

  /** Closes the input. */
  async close(): Promise<void> {
    await this.child.stdin.end();
  }

  /** Waits for the end; everything still unread on standard output counts as printed. */
  async ended(): Promise<Ran> {
    while (!(await this.lines.next()).done);
    const exitCode = await this.child.exited;
    return {
      exitCode,
      stdout: this.printed.join("\n"),
      stderr: await new Response(this.child.stderr).text(),
    };
  }

  /** Goes away as a killed dispatcher does: nobody writes to the harness or reads what it says. Returns its exit code. */
  async vanish(): Promise<number> {
    await this.child.stderr.cancel();
    await this.close();
    return this.child.exited;
  }

  /** Asks the harness itself to end, again and again until it has. */
  async stopped(): Promise<Ran> {
    const asking = setInterval(() => this.child.kill("SIGTERM"), 20);
    try {
      return await this.ended();
    } finally {
      clearInterval(asking);
    }
  }
}
