/**
 * dispatch: an enrolled tick reads the refs and files the hub's copy cannot
 * hold through its checkout's clone (`lib/clone-reads.ts`). Over the hub's
 * forge fixture with a catalog that serializes an area, the tick plans what
 * a direct tick plans, and sends the forge no base branch head and no
 * catalog read: one listing of the clone's remote answers every base tip,
 * and the catalog is fetched there. A clone whose remote has two URLs is
 * not trusted, and those reads go to the forge, as without a hub. Each tick
 * runs in a child with its own home (fixtures.ts); the world's Git reaches
 * the forge's URL at the world's origin (`bin-fixtures.ts`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { SLUG, TICK_STAGES, type World } from "./fixtures.ts";
import { fromCopy, heldCopy, signedHub } from "./hub-copy-fixture.ts";
import {
  closeFixture,
  enroll,
  fixture,
  forgeCalls,
  making,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";

afterEach(closeFixture);

const CATALOG_PATH = ".config/change-areas.yaml";
const CATALOG = `areas:
  migrations:
    title: Migrations
    category: data
    paths: ["db/migrations/**"]
    workspace: []
    impliedBy: []
    deployTier: none
    serialize: true
`;
const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
dispatch:
  identity: factory-bot
  followup_command: /followup
drive:
  change_areas_catalog: ${CATALOG_PATH}
`;

/** What the forge is asked for a base branch's head or for the catalog. */
const CLONE_PART = ["git/ref/heads/", `contents/${CATALOG_PATH}`];

/** Commit `files` to the world's checkout and push them to its origin's `main`, where the clone's reads find them. */
function publish(w: World, files: Record<string, string>): void {
  const git = (...args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(["git", "-C", w.repo, ...args], {
        env: w.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
      `git ${args.join(" ")}`,
    );
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(w.repo, path, ".."), { recursive: true });
    writeFileSync(join(w.repo, path), text);
    git("add", path);
  }
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.com",
    "commit",
    "-q",
    "-m",
    "serialize migrations",
  );
  git("push", "-q", "origin", "HEAD:main");
}

/** The hub's forge fixture with a catalog that serializes migrations, both pull requests changing one. */
function serializing(): World {
  const w = fixture();
  w.setConfig(CONFIG);
  w.setRepoFile(CATALOG_PATH, CATALOG);
  publish(w, { ".config/jig.yaml": CONFIG, [CATALOG_PATH]: CATALOG });
  w.setFiles(7, ["db/migrations/0007.sql"]);
  w.setFiles(8, ["db/migrations/0008.sql"]);
  writeFileSync(join(w.dir, "threads-7"), "0");
  writeFileSync(join(w.dir, "base-head"), "c".repeat(40));
  return w;
}

/** An enrolled tick over `w`, its hub serving the fixture's copy; the forge calls it made. */
async function enrolledTick(w: World) {
  const hub = signedHub(fromCopy(heldCopy(w)));
  try {
    enroll(w, hub.server.url.origin, hub.fingerprint);
    const receipt = await tick(w, { JIG_LOG: "debug" });
    return { receipt, calls: forgeCalls(w) };
  } finally {
    await hub.server.stop(true);
  }
}

describe("an enrolled tick's reads through the clone", () => {
  it("reads base branch heads and the catalog in the clone, planning what a direct tick plans", async () => {
    const d = serializing();
    machineFile(d, [account(d, "a", "a@example.com")], {}, TICK_STAGES);
    const direct = await tick(d);
    const directCalls = forgeCalls(d);
    closeFixture();
    expect(making(directCalls, [`contents/${CATALOG_PATH}`])).not.toEqual([]);
    const { receipt, calls } = await enrolledTick(serializing());
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(outcome(direct));
    expect(making(calls, CLONE_PART)).toEqual([]);
    expect(receipt.repos[0]?.prFiles?.map((f) => f.status)).toEqual([
      "fresh",
      "fresh",
    ]);
  }, 120_000);

  it("reads them on the forge, and says why, when the clone's remote has two URLs", async () => {
    const w = serializing();
    const r = Bun.spawnSync(
      [
        "git",
        "-C",
        w.repo,
        "config",
        "--add",
        "remote.origin.url",
        "/elsewhere",
      ],
      { env: w.env, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(r, 0, "git config --add");
    const { receipt, calls } = await enrolledTick(w);
    expect(making(calls, [`contents/${CATALOG_PATH}`])).not.toEqual([]);
    expect(making(calls, ["git/ref/heads/"])).not.toEqual([]);
    for (const what of ["the head of branch main", CATALOG_PATH])
      expect(receipt.stderr).toContain(`${what} was not read in the clone`);
    expect(receipt.stderr).toContain("2 URLs");
  }, 120_000);
});
