// Scope: a host in a process of its own that takes one Jira issue, or settles
// what the process before it left, and that can end itself at any point right
// before or right after a save or a write. Nothing of it is told beforehand.
import { readFileSync, writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isRecord } from "../../plugin/shared/guards.ts";
import type { ChildInput } from "./hub-jira-e2e-world.ts";
import { HubFixtureError } from "./hub-server-data.ts";

const isChildInput = (value: unknown): value is ChildInput =>
  isRecord(value) &&
  (value.mode === "take" || value.mode === "recover") &&
  typeof value.dir === "string" &&
  typeof value.hostConfigFile === "string";

const said: unknown = JSON.parse(process.argv[2] ?? "");
if (!isChildInput(said)) throw new HubFixtureError("No input for the child");
const input = said;
let passed = 0;
function point(name: string) {
  passed += 1;
  writeSync(1, `point ${passed} ${name}\n`);
  if (passed === input.killAt) process.kill(process.pid, "SIGKILL");
}
Object.assign(globalThis, { point });

const send = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (...[url, init]: Parameters<typeof fetch>) => {
    const { method = "GET" } = init ?? {};
    const path = new URL(String(url)).pathname.split("/").at(-1);
    if (
      method === "GET" ||
      !/^(assignee|transitions|comment|\d+)$/.test(path ?? "")
    )
      return await send(url, init);
    point(`before ${method} ${path}`);
    const answer = await send(url, init);
    point(`after ${method} ${path}`);
    return answer;
  },
  { preconnect: send.preconnect },
);
// Every private file of a host is written and removed by this one module.
Bun.plugin({
  name: "points",
  setup(build) {
    build.onLoad(
      { filter: /dispatcher\/src\/private-file\.ts$/ },
      ({ path }) => ({
        loader: "ts",
        contents: `${readFileSync(path, "utf8")
          .replace("export function writePrivate(", "function writeIt(")
          .replace("export function removePrivate(", "function removeIt(")}
const named = (path) => path.includes(".attempts/") ? "slot" : "other";
export function writePrivate(...args) {
  const phase = /"phase":"(\\w+)"/.exec(String(args[1]))?.[1] ?? "";
  if (named(args[0]) === "slot") point("before save " + phase);
  writeIt(...args);
  if (named(args[0]) === "slot") point("after save " + phase);
}
export function removePrivate(...args) {
  if (named(args[0]) === "slot") point("before remove");
  removeIt(...args);
  if (named(args[0]) === "slot") point("after remove");
}`,
      }),
    );
  },
});

const { SUPPORTED } = await import(
  "../../packages/dispatcher/src/host/linear-claim.ts"
);
(SUPPORTED as Set<string>).add("jira");
const { openAttempts } = await import("./hub-linear-e2e-harness.ts");
const { runHost } = await import("../../packages/dispatcher/src/host/loop.ts");

const host = openAttempts(input as never, {}, {}, async (ms, signal) => {
  await sleep(Math.min(ms, 2), undefined, signal ? { signal } : undefined);
});
const { events, shutdown, ports } = host;
if (input.mode === "take") await host.takeNewest();
else {
  const running = runHost(
    { ...ports, takeOver: host.takeOver },
    shutdown.signal,
  );
  const end = AbortSignal.timeout(25_000);
  while (ports.slots.held().length > 0 && !end.aborted) await sleep(5);
  shutdown.abort();
  await running;
}
for (const event of events) console.log(JSON.stringify(event));
