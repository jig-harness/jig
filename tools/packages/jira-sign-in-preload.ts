// Scope: loaded before the installed program by the tests of the Jira sign-in.
// Requests to Atlassian go to the test's loopback server and any other address
// is refused. The test moves the program's clock, loses its answers, fills its
// disk, or kills it at the step it names.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { HubFixtureError } from "./hub-server-data.ts";

const HOSTS = ["auth.atlassian.com", "api.atlassian.com"];
const {
  JIG_TEST_ATLASSIAN_URL: standIn = "",
  JIG_TEST_CLOCK_FILE: clockFile = "",
  JIG_TEST_KILL_AT: killAt = "",
  JIG_TEST_STEPS_FILE: stepsFile = "",
  JIG_TEST_LOST_ANSWERS: lost = "0",
  JIG_TEST_UNREACHABLE: unreachable = "",
  JIG_TEST_FULL_FROM_WRITE: fullFrom = "",
  JIG_TEST_SHORT_DEADLINES: short = "",
} = process.env;

const { appendFileSync, readFileSync, writeFileSync } = fs;
const send = globalThis.fetch;

const now = Temporal.Now.instant.bind(Temporal.Now);
Temporal.Now.instant = () =>
  now().add({ milliseconds: Number(readFileSync(clockFile, "utf8")) });

let steps = 0;
/** One place where the machine can stop. */
function step(name: string, half: () => void = () => undefined): void {
  steps += 1;
  if (stepsFile) appendFileSync(stepsFile, `${name}\n`);
  if (String(steps) !== killAt) return;
  half();
  process.kill(process.pid, "SIGKILL");
}

let writes = 0;
/** The disk may be full, or the machine stop in the middle of a write. */
function beginWrite(file: number, text: unknown): void {
  writes += 1;
  if (fullFrom && writes >= Number(fullFrom))
    throw Object.assign(new HubFixtureError("full"), { code: "ENOSPC" });
  step("half-written", () => writeFileSync(file, String(text).slice(0, 9)));
}

type Call = (...args: unknown[]) => unknown;
const files = fs as unknown as Record<string, Call>;
for (const name of [
  "mkdirSync",
  "chmodSync",
  "rmdirSync",
  "rmSync",
  "openSync",
  "writeFileSync",
  "fchownSync",
  "fsyncSync",
  "renameSync",
  "closeSync",
]) {
  const real = files[name] as Call;
  files[name] = (...args) => {
    const isRead = name === "openSync" && args[1] !== "wx";
    if (!isRead) step(name);
    if (name === "writeFileSync") beginWrite(args[0] as number, args[1]);
    return real(...args);
  };
}
// The bundle imports these by name.
syncBuiltinESMExports();

if (short) {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  AbortSignal.timeout = (ms) => timeout(ms / 50);
}

let toLose = Number(lost);
/** Where the test's server answers for Atlassian. */
function stoodIn(input: string | URL | Request): URL {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.protocol !== "https:" || !HOSTS.includes(url.host))
    throw new HubFixtureError(`no test stands in for ${url.host}`);
  return new URL(`/${url.host}${url.pathname}${url.search}`, standIn);
}

globalThis.fetch = Object.assign(
  async (input: string | URL | Request, init?: BunFetchRequestInit) => {
    // The Hub's administration socket on this machine.
    if (init?.unix) return await send(input, init);
    const address = stoodIn(input);
    step("send");
    if (unreachable) throw new HubFixtureError("unreachable");
    const answer = await send(address, init);
    const body = await answer.text();
    // The server has done its part, and the program does not know it yet.
    step("answered");
    if (toLose > 0) {
      toLose -= 1;
      throw new HubFixtureError("the answer is lost");
    }
    return new Response(body, answer);
  },
  { preconnect: send.preconnect },
);
