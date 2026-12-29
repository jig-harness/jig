// Scope: the administrator's commands about teams, each as its own process that
// asks a running Hub over its administration socket: what they say, what they
// refuse, and which of them a quarantined Hub still does.
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { openAdministration } from "../../packages/hub/src/program/administration-channel.ts";
import {
  enrollmentScratch,
  openHost,
  request,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { openTeams } from "./hub-teams-fixture.ts";

/** The command line on the server of this Hub. */
async function commandLine(
  scratch: Scratch,
  { admin, config: { databasePath } }: TestHub,
  isQuarantined = () => false,
) {
  const file = join(scratch.directory, "hub.json");
  const digest = "a".repeat(64);
  const address = { hostname: "127.0.0.1", port: 1 };
  const unread = join(scratch.directory, "unread");
  writeFileSync(
    file,
    JSON.stringify({
      instanceId: "hub",
      generation: 1,
      databasePath,
      expectedManifestDigest: digest,
      expectedPackageDigest: digest,
      compatiblePackageDigests: [],
      expectedRelayDigest: digest,
      relayPath: unread,
      recoveryUrlFile: unread,
      recoveryOperatorUrlFile: unread,
      signingKeyFile: unread,
      authMode: "hub",
      dashboardOrigin: "http://viewer.test",
      listeners: {
        webhooks: address,
        host: address,
        feed: address,
        auth: address,
      },
      shutdownMs: 2000,
    }),
  );
  const channel = await openAdministration(
    { databasePath, instanceId: "hub", fenceToken: 1 },
    {
      ...admin,
      quarantine: () => ({ ...admin.quarantine(), active: isQuarantined() }),
    },
    console.error,
  );
  return {
    /** What `team` prints, or how it refuses. */
    async team(...args: readonly string[]) {
      const main = join(import.meta.dir, "../../packages/hub/src/main.ts");
      const child = Bun.spawn([process.execPath, main, "team", file, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, code] = await Promise.all([
        child.stdout.text(),
        child.stderr.text(),
        child.exited,
      ]);
      return code === 0 ? JSON.parse(stdout) : stderr.trim();
    },
    [Symbol.asyncDispose]: () => channel[Symbol.asyncDispose](),
  };
}

test("an administrator lists, sets and removes a team by its groups and machines", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  let held = false;
  await using line = await commandLine(scratch, hub, () => held);
  const { team } = line;
  expect(await team("list")).toMatchObject([
    { team: "north", groups: ["north-people"], machines: [ids.north] },
    { team: "south", groups: ["south-people"], machines: [ids.south] },
  ]);
  const wide = ["set", "north", "--group", "north-people", "--group", "guests"];
  const both = ["--machine", ids.north, "--machine", ids.south];
  const made = {
    team: "north",
    groups: ["guests", "north-people"],
    machines: [ids.north, ids.south].toSorted(),
    status: "active",
    revision: 2,
  };
  expect(await team(...wide, ...both)).toEqual({ ...made, changed: true });
  expect(await team(...wide, ...both)).toEqual({ ...made, changed: false });
  // A team may have no machine yet, and never no group.
  expect(await team("set", "west", "--group", "guests")).toMatchObject({
    machines: [],
    changed: true,
  });
  expect(await team("set", "west")).toContain("--group");
  expect(await team("set", "West end", "--group", "guests")).toContain(
    "lower case",
  );
  expect(await team("list", "west")).toContain("team <configuration> list");
  expect(await team("rename", "west")).toContain("team <configuration> list");
  expect(await team("remove", "east")).toContain("not-found");

  // A quarantined Hub admits nothing new, and still takes away.
  held = true;
  expect(await team(...wide)).toContain("quarantine-active");
  expect(await team("remove", "west")).toMatchObject({
    status: "removed",
    changed: true,
  });
  expect(
    (await team("list")).map(({ team: name }: { team: string }) => name),
  ).toEqual(["north", "south"]);
}, 60_000);

test("a damaged team is listed as such, and can be set again or removed", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  await using line = await commandLine(scratch, hub);
  const south = { team: "south", status: "active", machines: [ids.south] };
  scene.damage("north", "cut");
  expect(await line.team("list")).toEqual([
    { team: "north", status: "damaged" },
    expect.objectContaining(south),
  ]);
  expect(hub.admin.signIn()).toMatchObject({
    teams: [],
    damagedTeams: ["north"],
  });
  const again = ["--group", "north-people", "--machine", ids.north];
  const whole = { team: "north", status: "active", machines: [ids.north] };
  expect(await line.team("set", "north", ...again)).toMatchObject({
    ...whole,
    revision: 2,
    changed: true,
  });
  expect(await line.team("list")).toMatchObject([whole, south]);
  scene.damage("north", "cut");
  expect(await line.team("remove", "north")).toMatchObject({
    status: "removed",
    revision: 3,
    changed: true,
  });
  expect(await line.team("list")).toMatchObject([south]);
}, 60_000);

test("a team names shared machines that are enrolled, and the refusal says which is not", async () => {
  using scratch = enrollmentScratch();
  await using scene = await openTeams(scratch);
  const { hub, ids } = scene;
  const { hostId: own } = await openHost(scratch, hub, "own").join({
    ...request,
    hostKind: "personal",
  });
  await using line = await commandLine(scratch, hub);
  const set = (hostId: string) =>
    line.team("set", "north", "--group", "north-people", "--machine", hostId);
  expect(await set(own)).toContain(`${own} is a personal machine`);
  expect(await set("nobody")).toContain(
    "no enrolled machine has the ID nobody",
  );
  await hub.admin.revokeHost({ hostId: ids.south, actor: "operator" });
  expect(await set(ids.south)).toContain(
    `no enrolled machine has the ID ${ids.south}`,
  );
  expect(hub.admin.teams()).toMatchObject([
    { machines: [ids.north], revision: 1 },
    { machines: [ids.south] },
  ]);
}, 60_000);
