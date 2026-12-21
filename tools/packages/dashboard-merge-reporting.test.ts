// Scope: a dispatcher host that sends no merges. Its settings hold no merge
// credential, and it reports only whether its agents are kept from the
// dashboard's origin and the browser's state.
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostConfig } from "../../packages/dispatcher/src/host/config.ts";
import type { HostHub } from "../../packages/dispatcher/src/host/hub.ts";
import { hostEffects } from "../../packages/dispatcher/src/host/publication.ts";
import { publisherMergeCycle } from "../../packages/dispatcher/src/publisher/merge-send.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import {
  exposedPrivate,
  mergeMountExposes,
} from "../../packages/harness/src/merge-isolation-inside.ts";
import type { PublisherMergeRequest } from "../../packages/protocol/src/contract/entry.ts";

type Payload = PublisherMergeRequest["payload"];

const REPO = "sample/widgets";
const ORIGIN = "https://dashboard.example";

/** A host whose harness records each probe's arguments and refuses a probe
 * that names a path in `exposed`. */
function host(merge: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "jig-merge-reporting-"));
  const file = (name: string, text: string) => {
    const path = join(root, name);
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  };
  const browserState = join(root, "browser");
  mkdirSync(browserState);
  const exposed = file("exposed", "");
  const probes = file("probes", "");
  const program = file(
    "harness",
    `#!/bin/sh
echo "$*" >> '${probes}'
for path; do grep -qxF "$path" '${exposed}' && exit 1; done
echo merge isolation verified`,
  );
  chmodSync(program, 0o700);
  const text = JSON.stringify({
    repositories: [REPO],
    tokenFile: file("publish", "publish-token\n"),
    committer: { name: "Jig", email: "jig@example.test" },
    merge: { send: false, dashboardOrigin: ORIGIN, browserState, ...merge },
  });
  const sent: Payload[] = [];
  const hub = {
    self: () => ({}),
    client: {
      signed: async (_path: string, { payload }: { payload: Payload }) => {
        sent.push(payload);
        return { payload: { step: "idle" } };
      },
    },
  } as unknown as HostHub;
  const config = {
    instance: "hub",
    state: root,
    publisherFile: file("publisher.json", text),
    attempts: join(root, "attempts"),
    unpublished: join(root, "unpublished"),
    repositories: {},
    harness: { program },
  } as unknown as HostConfig;
  let nowMs = 0;
  const logged: object[] = [];
  const tick = publisherMergeCycle(
    config,
    parseSettings(text),
    hub,
    () => nowMs,
    (event, details) => logged.push({ event, ...details }),
  );
  return {
    browserState,
    config,
    hub,
    sent,
    logged,
    probes: () => readFileSync(probes, "utf8").trim().split("\n"),
    expose: (path: string) => writeFileSync(exposed, `${path}\n`),
    later: (ms: number) => {
      nowMs += ms;
    },
    tick: async () => tick?.(new AbortController().signal),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}

const settingsWith = (merge: object) =>
  parseSettings(
    JSON.stringify({
      repositories: [REPO],
      tokenFile: "/private/publish",
      committer: { name: "Jig", email: "jig@example.test" },
      merge,
    }),
  ).merge;

test('"send": false takes the dashboard and the browser, and refuses every merge credential', () => {
  const dashboard = { send: false, dashboardOrigin: ORIGIN };
  expect(settingsWith({ ...dashboard, browserState: "/private/b" })).toEqual({
    send: false,
    dashboardOrigin: ORIGIN,
    browserState: "/private/b",
  });
  expect(settingsWith({ ...dashboard, browserState: "none" })).toEqual({
    send: false,
    dashboardOrigin: ORIGIN,
  });
  for (const [extra, named] of [
    [{ tokenFile: "/private/merge" }, "remove tokenFile"],
    [{ tokenFiles: { sample: "/private/merge" } }, "remove tokenFiles"],
    [{ frontSecretFile: "/private/front" }, "remove frontSecretFile"],
    [{ identity: "app" }, "remove identity"],
    [
      { frontSecretFile: "/private/front", tokenFile: "/private/merge" },
      "remove tokenFile and frontSecretFile",
    ],
  ] as const)
    expect(() =>
      settingsWith({ ...dashboard, browserState: "none", ...extra }),
    ).toThrow(`a host with "send": false holds no merge credential; ${named}`);
  // The browser must be named, or stated absent, on both kinds of host.
  for (const browserState of [undefined, "", "relative/path", "None"])
    expect(() => settingsWith({ ...dashboard, browserState })).toThrow(
      "merge.browserState",
    );
  expect(() =>
    settingsWith({ ...dashboard, send: "no", browserState: "none" }),
  ).toThrow("The merge settings take send");
  expect(
    settingsWith({
      tokenFile: "/private/merge",
      dashboardOrigin: ORIGIN,
      browserState: "none",
      frontSecretFile: "/private/front",
    }),
  ).toEqual({
    send: true,
    identity: "app",
    dashboardOrigin: ORIGIN,
    frontSecretFile: "/private/front",
    tokenFiles: { sample: "/private/merge" },
  });
});

test("a host that sends no merges reports its proof, and never polls for a merge", async () => {
  using reporting = host({});
  await reporting.tick();
  expect(reporting.sent).toEqual([
    { step: "report", isolated: true, dashboardOrigin: ORIGIN },
  ]);
  // The probe is asked for the origin and the browser's state only.
  expect(reporting.probes()).toEqual([
    `merge-isolation-probe ${ORIGIN} ${reporting.browserState}`,
  ]);
  expect(reporting.logged).toEqual([{ event: "merge-isolated", send: false }]);
  // An agent that could see the browser's state turns the report off.
  reporting.expose(reporting.browserState);
  await reporting.tick();
  expect(reporting.sent.at(-1)).toMatchObject({ isolated: true });
  reporting.later(60_000);
  await reporting.tick();
  expect(reporting.sent.at(-1)).toEqual({
    step: "report",
    isolated: false,
    dashboardOrigin: ORIGIN,
  });
  expect(reporting.logged.at(-1)).toMatchObject({
    event: "merge-off",
    send: false,
  });
  expect(reporting.sent.every(({ step }) => step === "report")).toBe(true);
});

test("a host that says no browser is here still proves the dashboard's origin unreachable", async () => {
  using none = host({ browserState: "none" });
  await none.tick();
  expect(none.probes()).toEqual([`merge-isolation-probe ${ORIGIN}`]);
  expect(none.sent).toMatchObject([{ isolated: true }]);
  // The harness refuses when an agent could reach the origin.
  none.expose(ORIGIN);
  none.later(60_000);
  await none.tick();
  expect(none.sent.at(-1)).toMatchObject({ isolated: false });
});

test("a named browser state that is missing is no proof", async () => {
  using lost = host({ browserState: "/no/such/browser" });
  await lost.tick();
  expect(lost.sent).toMatchObject([{ step: "report", isolated: false }]);
  expect(lost.logged).toMatchObject([
    { event: "merge-off", reason: "The browser's state cannot be read" },
  ]);
});

test("no agent may be shown the browser's state of a host that sends no merges", () => {
  using reporting = host({});
  const effects = hostEffects(
    reporting.config,
    "host",
    reporting.hub,
    { now: () => 0, sleep: async () => undefined },
    () => undefined,
  );
  const hidden = effects.mergePrivatePaths ?? [];
  expect(hidden).toEqual([reporting.browserState]);
  expect(
    mergeMountExposes(JSON.stringify(hidden), [reporting.browserState]),
  ).toBe(true);
  using none = host({ browserState: "none" });
  expect(
    hostEffects(
      none.config,
      "host",
      none.hub,
      { now: () => 0, sleep: async () => undefined },
      () => undefined,
    ).mergePrivatePaths,
  ).toBeUndefined();
});

test("a private file that is missing now stops no agent, and is still hidden once it appears", () => {
  using reporting = host({});
  const missing = join(reporting.browserState, "later", "token");
  const env = { JIG_MERGE_PRIVATE_PATHS: JSON.stringify([missing]) };
  expect(exposedPrivate(env, [reporting.browserState])).toBe(
    "the publisher's private files",
  );
  expect(exposedPrivate(env, ["/usr"])).toBeUndefined();
});
