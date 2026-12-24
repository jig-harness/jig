// Scope: the sign-in managed Codex runs on: one of the hub's own, in a
// directory nobody else signs in with, read and renewed outside the agent's
// isolation. Codex renews a sign-in with a token that serves once, and does
// not take turns with another Codex process that does the same, so every look
// at this directory holds a lock. Codex itself renews and writes; this module
// asks it to, and reads only what a request to the model needs.
import { spawn } from "node:child_process";
import {
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Environment } from "./agent-env.ts";
import type { LimitsWindow } from "./limits-command.ts";
import { errorName } from "./refusal.ts";
import { fields, type Fields, parseJson } from "./shape.ts";
import { now, within } from "./time.ts";

/** Names the directory of the hub's own Codex sign-in, for the harness alone. */
const CODEX_HOME = "CODEX_HOME";
const FLOCK = "/usr/bin/flock";
/** How long a look may take, its wait for the others' looks included. */
const LOOK_MS = 18_000;
const LOCK_SECONDS = 12;
/** A sign-in with less left than this is renewed, whatever the order needs. */
const RENEWED_BEFORE_MS = 24 * 3_600_000;
/** And it must outlast an order's deadline by this much. */
const SPARE_MS = 10 * 60_000;

/** What a request to the model carries of the sign-in. It renews nothing. */
export interface CodexAccess {
  readonly token: string;
  readonly account: string;
}

/** What the sign-in is good for at this moment. */
export type CodexLook = { readonly windows?: readonly LimitsWindow[] } & (
  | { readonly state: "ok"; readonly access: CodexAccess }
  | {
      readonly state: "rate-limited";
      readonly resetsAtMs: number | undefined;
      readonly reason: string;
    }
  | {
      readonly state: "credential-revoked" | "unknown";
      readonly reason: string;
    }
);

type Unusable = Exclude<CodexLook, { state: "ok" | "rate-limited" }>;
const revoked = (reason: string): Unusable => ({
  state: "credential-revoked",
  reason,
});
const unknown = (reason: string): Unusable => ({ state: "unknown", reason });

const inside = (value: unknown, name: string): Fields => {
  const object = fields(value, name);
  return object.ok ? object.value : {};
};
const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;
const numberOf = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** Why `dir` is not a directory of the hub's own that only this user reads, or undefined. */
function directoryProblem(dir: string, env: Environment): string | undefined {
  if (!isAbsolute(dir)) return `${CODEX_HOME} is not an absolute path`;
  try {
    const { uid, mode } = statSync(dir);
    if (uid !== process.getuid?.() || (mode & 0o077) !== 0)
      return `${CODEX_HOME} names a directory that others than its owner can open`;
    const persons = join(env.HOME || homedir(), ".codex");
    if (existsSync(persons) && realpathSync(dir) === realpathSync(persons))
      return `${CODEX_HOME} names the person's own Codex directory, whose sign-in their sessions renew; sign in to one of the hub's own`;
    return undefined;
  } catch (error) {
    return `${CODEX_HOME} cannot be read (${errorName(error)})`;
  }
}

interface Held extends CodexAccess {
  readonly endsAtMs: number;
}

/** The sign-in file's access token, with the time written in it. */
function heldIn(dir: string): Held | string {
  let body: string;
  try {
    const path = join(dir, "auth.json");
    const { uid, mode, nlink } = lstatSync(path);
    const isFile = (mode & constants.S_IFMT) === constants.S_IFREG;
    // A link would lead to a sign-in that others renew without this lock.
    if (!isFile || nlink !== 1 || uid !== process.getuid?.() || mode & 0o077)
      return "the Codex sign-in is not a file of its own that only this user can open";
    body = readFileSync(path, "utf8");
  } catch (error) {
    return `there is no Codex sign-in in the directory ${CODEX_HOME} names (${errorName(error)})`;
  }
  const file = parseJson(body, fields, "the sign-in");
  const tokens = inside(file.ok ? file.value.tokens : undefined, "tokens");
  const token = textOf(tokens.access_token);
  const account = textOf(tokens.account_id);
  if (token === undefined || account === undefined)
    return "the Codex sign-in is not one with a ChatGPT account";
  const claims = parseJson(
    Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    fields,
    "the access token",
  );
  const ends = numberOf(claims.ok ? claims.value.exp : undefined);
  return ends === undefined
    ? "the Codex sign-in does not say how long it lasts"
    : { token, account, endsAtMs: ends * 1_000 };
}

/** Complete windows from the account-wide Codex snapshot. */
function windowsOf(limits: Fields): readonly LimitsWindow[] {
  const snapshot = inside(limits.rateLimits, "limits");
  return ["primary", "secondary"].flatMap((slot) => {
    const window = inside(snapshot[slot], slot);
    const usedPercent = numberOf(window.usedPercent);
    const resetsAtMs = resetAt(numberOf(window.resetsAt));
    if (
      usedPercent === undefined ||
      usedPercent < 0 ||
      resetsAtMs === undefined
    )
      return [];
    const minutes = numberOf(window.windowDurationMins);
    const short = minutes === undefined ? slot === "primary" : minutes <= 1_440;
    const durationMs = (minutes ?? 0) * 60_000;
    return {
      name: short ? "short" : "weekly",
      usedPercent,
      resetsAtMs,
      ...(durationMs > 0 && Number.isSafeInteger(durationMs)
        ? { durationMs }
        : {}),
    };
  });
}

/** The windows of a limit that are used up, by the time each starts again. */
function reached(limits: Fields): Pick<
  Extract<CodexLook, { state: "rate-limited" }>,
  "resetsAtMs"
> & {
  readonly isReached: boolean;
} {
  const snapshot = inside(limits.rateLimits, "limits");
  const spent = ["primary", "secondary"]
    .map((name) => inside(snapshot[name], name))
    .filter((window) => (numberOf(window.usedPercent) ?? 0) >= 100);
  const resets = spent.flatMap(
    ({ resetsAt }) => resetAt(numberOf(resetsAt)) ?? [],
  );
  return {
    // Bought credits would carry on past the included usage, and nobody agreed
    // to spend them here: only the included usage counts.
    isReached:
      limits.ordinaryUsageAllowed === false ||
      (limits.ordinaryUsageAllowed !== true &&
        (spent.length > 0 ||
          textOf(snapshot.rateLimitReachedType) !== undefined)),
    resetsAtMs: resets.length === 0 ? undefined : Math.max(...resets),
  };
}

/** No limit lasts longer, so a time further off is no time. */
const LONGEST_LIMIT_MS = 400 * 24 * 3_600_000;
/** The time that a service names in seconds, in milliseconds; undefined when it cannot be one. */
export function resetAt(seconds: number | undefined): number | undefined {
  const ms = Math.round((seconds ?? Number.NaN) * 1_000);
  return Math.abs(ms - now()) < LONGEST_LIMIT_MS ? ms : undefined;
}

const instantText = (ms: number): string =>
  Temporal.Instant.fromEpochMilliseconds(ms).toString({
    smallestUnit: "second",
  });

/** How a limit says when it ends, in a refusal's reason. */
export const resetText = (resetsAtMs: number | undefined): string =>
  resetsAtMs === undefined
    ? "it named no time at which it resets"
    : `it resets at ${instantText(resetsAtMs)}`;

/** What Codex's own process gets: a home in the sign-in's directory, and the way to the network. */
const NETWORK = /^(?:(?:HTTPS?|NO|ALL)_PROXY|SSL_CERT_(?:FILE|DIR)|LANG)$/i;
const lookEnv = (env: Environment, dir: string): Record<string, string> => ({
  ...Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) =>
      value !== undefined && NETWORK.test(name) ? [[name, value]] : [],
    ),
  ),
  HOME: dir,
  [CODEX_HOME]: dir,
  PATH: "/usr/bin:/bin",
});

/** Codex's app server on the sign-in, held under the directory's lock until `end`. */
function appServer(program: string, env: Environment, dir: string) {
  const child = spawn(
    FLOCK,
    [
      ...["--close", "--wait", String(LOCK_SECONDS), join(dir, "jig.lock")],
      ...[program, "app-server", "--disable", "apps", "--disable", "plugins"],
    ],
    {
      cwd: dir,
      env: lookEnv(env, dir),
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
    },
  );
  const waiting = new Map<number, (answer: Fields | undefined) => void>();
  const over = (): void => {
    for (const settle of waiting.values()) settle(undefined);
    waiting.clear();
  };
  child.once("error", over);
  child.once("close", over);
  child.stdin.on("error", over);
  let held = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (held + chunk).split("\n");
    held = lines.pop() ?? "";
    for (const line of lines) {
      const message = parseJson(line, fields, "message");
      if (!message.ok || typeof message.value.id !== "number") continue;
      waiting.get(message.value.id)?.(message.value);
      waiting.delete(message.value.id);
    }
  });
  let last = 0;
  const send = (message: Fields): void => {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  };
  return {
    send,
    /** The whole answer, or undefined when the server ended without one. */
    ask(method: string, params: Fields): Promise<Fields | undefined> {
      last += 1;
      const id = last;
      const answer = new Promise<Fields | undefined>((resolve) =>
        waiting.set(id, resolve),
      );
      if (child.exitCode !== null || child.pid === undefined) over();
      else send({ id, method, params });
      return answer;
    },
    /** Lets the server end by itself, and ends it when it does not. */
    async end(): Promise<void> {
      const closed = new Promise<true>((resolve) => {
        if (child.exitCode !== null || child.pid === undefined) resolve(true);
        else child.once("close", () => resolve(true));
      });
      child.stdin.end();
      if (await within(2_000, closed, false)) return;
      if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      await within(1_000, closed, false);
    },
  };
}
type AppServer = ReturnType<typeof appServer>;

/** Renews the sign-in when it is due, with the lock held. */
async function renewed(
  server: AppServer,
  dir: string,
  neededUntilMs: number,
): Promise<Held | Unusable> {
  const before = heldIn(dir);
  if (typeof before === "string") return revoked(before);
  if (before.endsAtMs > Math.max(now() + RENEWED_BEFORE_MS, neededUntilMs))
    return before;
  const answer = await server.ask("account/read", { refreshToken: true });
  const after = heldIn(dir);
  if (typeof after === "string") return revoked(after);
  // One that could not be renewed this time still serves while it lasts.
  if (after.endsAtMs > neededUntilMs) return after;
  return inside(answer?.result, "result").account === null
    ? revoked("the Codex sign-in was refused when it was to be renewed")
    : unknown("the Codex sign-in could not be renewed in time");
}

async function looked(
  server: AppServer,
  dir: string,
  neededUntilMs: number,
): Promise<CodexLook> {
  const hello = await server.ask("initialize", {
    clientInfo: { name: "jig", title: null, version: "1" },
    capabilities: null,
  });
  if (hello === undefined)
    return unknown("Codex did not start to look at its sign-in");
  server.send({ method: "initialized" });
  const held = await renewed(server, dir, neededUntilMs);
  if ("state" in held) return held;
  const answer = await server.ask("account/rateLimits/read", {
    excludeResetCreditDetails: true,
  });
  const limits = inside(answer?.result, "limits");
  const windows = windowsOf(limits);
  const { isReached, resetsAtMs } = reached(limits);
  if (isReached)
    return {
      state: "rate-limited",
      resetsAtMs,
      windows,
      reason: `the Codex account's usage limit is reached; ${resetText(resetsAtMs)}`,
    };
  // Bought credits could be spent unseen, so no answer is not taken for a yes.
  if (limits.ordinaryUsageAllowed !== true)
    return {
      ...unknown(
        "Codex could not say whether the account's included usage is spent",
      ),
      windows,
    };
  const { token, account } = held;
  return { state: "ok", access: { token, account }, windows };
}

/**
 * Looks at the hub's own Codex sign-in, and renews it when it would not last
 * until the order's deadline. It starts no agent and spends no tokens. It is
 * not broken off early, since a renewal cut short loses the sign-in.
 */
export async function lookAtCodex(
  program: string,
  env: Environment,
  deadlineAtMs = 0,
): Promise<CodexLook> {
  const dir = env[CODEX_HOME];
  if (!dir)
    return revoked(
      `codex has no sign-in: set ${CODEX_HOME} in the harness's environment to a directory that holds one of the hub's own`,
    );
  const problem = directoryProblem(dir, env);
  if (problem !== undefined) return revoked(problem);
  const missing = heldIn(dir);
  if (typeof missing === "string") return revoked(missing);
  const server = appServer(program, env, dir);
  try {
    return await within(
      LOOK_MS,
      looked(server, dir, Math.max(now(), deadlineAtMs) + SPARE_MS),
      unknown("Codex did not answer in time about its sign-in"),
    );
  } finally {
    await server.end();
  }
}
