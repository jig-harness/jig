/**
 * dispatch: an enrolled tick's serialization reads. Over the hub's forge
 * fixture with a catalog that serializes an area, the tick plans what a
 * direct tick plans and sends the forge no base branch head, no catalog
 * read and no file listing: one listing of the clone's remote answers every
 * base tip and the catalog is fetched there (`lib/clone-reads.ts`), and the
 * hub's copy lists each open pull request's changed files at its head
 * (`hub-forge-facts.ts` `servedFiles`). A clone whose remote has two URLs is
 * not trusted, and the refs and the catalog go to the forge; a hub that
 * stops answering mid-tick sends the file listings to the forge, plans the
 * same and notes it on the receipt. Each tick runs in a child with its own
 * home (fixtures.ts); the world's Git reaches the forge's URL at the
 * world's origin (`bin-fixtures.ts`).
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { SLUG, TICK_STAGES, type World } from "./fixtures.ts";
import {
  type Copy,
  fromCopy,
  heldCopy,
  type ReadAnswer,
  signedHub,
} from "./hub-copy-fixture.ts";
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

/** What the forge is asked for a pull request's changed files. */
const FILES_PART = ["/pulls/7/files?", "/pulls/8/files?"];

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
  // The pull requests sit on the base branch's tip, which witnesses the hub's listings.
  const tip = Bun.spawnSync(["git", "-C", w.repo, "rev-parse", "HEAD"], {
    env: w.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(tip, 0, "git rev-parse");
  const sha = tip.stdout.toString().trim();
  writeFileSync(join(w.dir, "base-head"), sha);
  const listing = join(w.dir, "prs-open.json");
  const open = JSON.parse(readFileSync(listing, "utf8")) as object[];
  w.setPrs(
    "open",
    open.map((pr) => ({ ...pr, baseRefOid: sha })),
  );
  return w;
}

/** An enrolled tick over `w`, its hub serving the fixture's copy as `answering` says; the forge calls it made. */
async function enrolledTick(
  w: World,
  answering: (copy: Copy) => ReadAnswer = fromCopy,
) {
  const hub = signedHub(answering(heldCopy(w)));
  try {
    enroll(w, hub.server.url.origin, hub.fingerprint);
    const receipt = await tick(w, { JIG_LOG: "debug" });
    return { receipt, calls: forgeCalls(w) };
  } finally {
    await hub.server.stop(true);
  }
}

describe("an enrolled tick's serialization reads", () => {
  it("reads base branch heads and the catalog in the clone and the files from the hub's copy, planning what a direct tick plans", async () => {
    const d = serializing();
    machineFile(d, [account(d, "a", "a@example.com")], {}, TICK_STAGES);
    const direct = await tick(d);
    const directCalls = forgeCalls(d);
    closeFixture();
    expect(making(directCalls, [`contents/${CATALOG_PATH}`])).not.toEqual([]);
    expect(making(directCalls, FILES_PART)).toHaveLength(2);
    const { receipt, calls } = await enrolledTick(serializing());
    expect(receipt.hub).toBeUndefined();
    expect(outcome(receipt)).toEqual(outcome(direct));
    expect(making(calls, CLONE_PART)).toEqual([]);
    expect(making(calls, FILES_PART)).toEqual([]);
    expect(receipt.repos[0]?.prFiles?.map((f) => f.status)).toEqual([
      "fresh",
      "fresh",
    ]);
  }, 120_000);

  it("reads the base heads and the catalog on the forge, and says why, when the clone's remote has two URLs", async () => {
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

  it("lists the files on the forge when the hub stops answering mid-tick, planning the same and noting it", async () => {
    const d = serializing();
    machineFile(d, [account(d, "a", "a@example.com")], {}, TICK_STAGES);
    const direct = outcome(await tick(d));
    closeFixture();
    const { receipt, calls } = await enrolledTick(
      serializing(),
      (copy) => (targets) =>
        targets.some((t) => t.kind === "pull") ? null : fromCopy(copy)(targets),
    );
    expect(receipt.hub?.code).toBeString();
    expect(outcome(receipt)).toEqual(direct);
    expect(making(calls, FILES_PART)).toHaveLength(2);
    expect(receipt.repos[0]?.hubNotServed).toEqual([
      {
        part: "forge",
        code: "not-held",
        reason: "the hub answered no read of the pull requests",
      },
    ]);
  }, 120_000);
});
