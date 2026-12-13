/**
 * Pickup route derivation (`route.ts`): returns the routed agent alongside
 * model and effort when routing is declared, and nulls when it is not.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import type { PickupRoute } from "../lib/route.ts";

const ROUTE_MODULE = resolve(import.meta.dir, "../lib/route.ts");

const dirs: string[] = [];

function repoWithConfig(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-route-test-"));
  dirs.push(dir);
  expectSpawnExit(Bun.spawnSync(["git", "init", "-q"], { cwd: dir }), 0);
  mkdirSync(join(dir, ".config"), { recursive: true });
  writeFileSync(join(dir, ".config", "jig.yaml"), yaml);
  return dir;
}

/** Run `pickupRoute` in a subprocess without the test preload's `JIG_OVERLAY`. */
function runPickupRoute(workspace: string): PickupRoute {
  const env = { ...process.env };
  delete env.JIG_OVERLAY;
  delete env.JIG_CONSUMER_ROOT;
  const ran = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `import { pickupRoute } from ${JSON.stringify(ROUTE_MODULE)};
       const workspace = process.argv[1];
       const route = await pickupRoute(
         { title: "Add widget", labels: [], type: "feature", size: "M" },
         workspace,
         15,
         { vendor: "claude", configDir: workspace },
       );
       console.log(JSON.stringify(route));`,
      workspace,
    ],
    { env },
  );
  expectSpawnExit(ran, 0);
  return JSON.parse(ran.stdout.toString("utf8")) as PickupRoute;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("pickupRoute", () => {
  it("returns the routed agent, model and effort when routing is declared", () => {
    const workspace = repoWithConfig(`
do_item:
  agents:
    default: Backend Agent
routing: {}
`);
    expect(runPickupRoute(workspace)).toMatchObject({
      agent: "Backend Agent",
      model: expect.any(String),
      effort: expect.any(String),
    });
  });

  it("returns null agent, model and effort when routing is not declared", () => {
    const workspace = repoWithConfig(`
do_item:
  agents:
    default: general-purpose
`);
    expect(runPickupRoute(workspace)).toMatchObject({
      agent: null,
      model: null,
      effort: null,
    });
  });
});
