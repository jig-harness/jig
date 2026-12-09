/**
 * drive-pr suite: a fake hub on the loopback address for drive-status.ts,
 * which answers its change feed and its reads of the hub's copy, a home
 * enrolled in it, and the waiting drive the probes run against it.
 */
import { afterEach, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHubCredentials } from "../../../hub/host/credentials.ts";
import {
  signedAnswer,
  signingKey,
} from "../../../hub/host/__tests__/signed-hub.ts";
import { closeDatabase } from "../../../shared/records/db.ts";
import {
  type Fixture,
  HEAD,
  probeIn,
  REVIEWER_RUN,
  writeFixture,
} from "./drive-pr-harness.ts";

export const key = signingKey();
export const REPOSITORY = "example-org/example-repo";
export const WATCH_CREDENTIAL = "w".repeat(43);
const homes: string[] = [];
const hubs: { stop(): void }[] = [];

/** Stop every hub and remove every home a test made, after each test. */
export function useHubFixtures(): void {
  afterEach(() => {
    for (const hub of hubs.splice(0)) hub.stop();
    for (const home of homes.splice(0)) {
      for (const database of [
        "dispatch/hub-drive-polls.sqlite",
        "tracker/budget.sqlite",
      ])
        closeDatabase(join(home, ".local/state/jig", database));
      rmSync(home, { recursive: true, force: true });
    }
  });
}

type Release = Record<string, unknown> | "fail";

/** One request the fake hub received. */
export interface HubRequest {
  at: number;
  path: string;
  authorization: string | null;
  body: Record<string, unknown>;
}

/**
 * A hub that mints a cursor at once and holds every later `changes` call
 * until the test releases it or its hold ends, and answers each `read` with
 * what `read` gives for its body: a signed answer, or 404 when it gives
 * nothing.
 */
export function fakeHub(
  read: (
    body: Record<string, unknown>,
  ) => { status?: number; body: unknown } | undefined = () => undefined,
) {
  const requests: HubRequest[] = [];
  let release: ((answer: Release) => void) | null = null;
  let heldSince: number | null = null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 60,
    async fetch(request) {
      const body = (await request.json()) as Record<string, unknown>;
      const path = new URL(request.url).pathname;
      requests.push({
        at: Date.now(),
        path,
        authorization: request.headers.get("authorization"),
        body,
      });
      if (path === "/v1/read") {
        const answer = read(body);
        return answer === undefined
          ? new Response("not found", { status: 404 })
          : signedAnswer(key, request.headers, answer.body, answer.status);
      }
      if (path !== "/v1/changes")
        return new Response("not found", { status: 404 });
      if (body.cursor === undefined)
        return signedAnswer(key, request.headers, {
          cursor: "c1",
          changes: [],
          resync: {
            code: "first-call",
            repositories: [],
            queues: [],
            targets: body.targets,
          },
        });
      heldSince = Date.now();
      const answer = await new Promise<Release>((resolve) => {
        release = resolve;
        setTimeout(
          () => resolve({ cursor: body.cursor, changes: [] }),
          Number(body.holdMs),
        );
      });
      release = null;
      heldSince = null;
      if (answer === "fail") return new Response("stopped", { status: 503 });
      return signedAnswer(key, request.headers, answer);
    },
  });
  const hub = {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    /** The requests to one call of the host protocol. */
    calls: (call: string) =>
      requests.filter((request) => request.path === `/v1/${call}`),
    heldSince: () => heldSince,
    release(answer: Release) {
      release?.(answer);
    },
    stop: () => server.stop(true),
  };
  hubs.push(hub);
  return hub;
}

/** A home enrolled in `hub` (unless `enrolled` is false), whose machine file names it (unless `named` is false). */
export function home(
  hub: { url: string },
  { named = true, enrolled = true } = {},
): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-drive-hub-"));
  homes.push(dir);
  mkdirSync(join(dir, ".jig"), { recursive: true });
  writeFileSync(
    join(dir, ".jig", "dispatch.yaml"),
    named
      ? `repositories: []\nhub: { url: "${hub.url}", fingerprint: "${key.fingerprint}" }\n`
      : "repositories: []\n",
  );
  if (enrolled)
    expect(
      writeHubCredentials(
        {
          host: "host-1",
          credential: "h".repeat(43),
          watchCredential: WATCH_CREDENTIAL,
          expiresAt: 4_102_444_800_000,
          url: hub.url,
          fingerprint: key.fingerprint,
        },
        join(dir, ".local/state/jig/dispatch/hub/credentials.json"),
      ).ok,
    ).toBe(true);
  return dir;
}

export const lines = (path: string) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
export const stamps = (path: string) =>
  lines(path).map((line) => Number(BigInt(line) / 1_000_000n));

/** Poll `probe` until it holds, for at most `ms`. */
export async function until(
  probe: () => boolean,
  ms = 20_000,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!probe()) {
    if (Date.now() >= deadline) return false;
    await Bun.sleep(20);
  }
  return true;
}

/**
 * A drive waiting on its reviewer (or on what `fixture` gives the forge),
 * polled by drive-status.ts in its waiting mode, with each `gh` call's
 * snapshot time (`times`), name (`log`) and every argument (`args`) kept.
 */
export function waitingDrive(
  homeDir: string,
  args: string[],
  fixture: Fixture = {},
  env: Record<string, string> = {},
) {
  const { dir, stateDir } = writeFixture({
    threads: [],
    reviewedSha: null,
    checkRuns: [{ ...REVIEWER_RUN, status: "in_progress", conclusion: null }],
    ...fixture,
  });
  const times = join(dir, "poll-times.log");
  const log = join(dir, "gh-calls.log");
  const calls = join(dir, "gh-args.log");
  const run = probeIn(
    dir,
    stateDir,
    fixture.head ?? HEAD,
    [...args, "--no-count"],
    {
      once: false,
      env: {
        HOME: homeDir,
        USERPROFILE: homeDir,
        JIG_HOME: join(homeDir, ".jig"),
        JIG_GH_CACHE: "off",
        DRIVE_PR_STUB_GH_TIMES: times,
        DRIVE_PR_STUB_GH_LOG: log,
        DRIVE_PR_STUB_GH_ARGS: calls,
        DRIVE_PR_STATUS_MIN_INTERVAL: "1",
        JIG__REVIEW__REVIEWER_POLL_MAX_SECONDS: "600",
        ...env,
      },
    },
  );
  return { run, times, log, args: calls };
}
