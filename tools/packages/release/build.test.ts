/**
 * The files and the list the release workflow signs, from a build of this
 * repository: signed by the workflow's own script, read by `jig`'s own
 * reader, and built again after a change to one part.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  type PartName,
  readManifest,
  type ReleaseManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import { versionOf } from "../../../packages/protocol/src/build-identity.ts";
import { hostPlatform } from "../harness/release.ts";
import { git } from "../../plugin/artifact.ts";
import { buildForSigning, PLATFORMS } from "./build.ts";
import { copiedRepository } from "./repo-fixture.ts";
import { isRunner, runJob, testScript } from "./workflow-fixture.ts";

const DATE = "2027-01-15";
const PARTS = [
  ...["dashboard", "dispatcher", "front", "hub", "integration"],
  ...["jig", "plugin"],
];

let scratch: string;
let repository: ReturnType<typeof copiedRepository>;
let first: Signed;

interface Signed {
  /** The release's folder, as the workflow's artifact holds it. */
  readonly files: string;
  readonly manifest: ReleaseManifest;
}

/** The list in `files`, read with the key in `written`. */
function read(files: string, written: string) {
  const key = trustedKey(written);
  if (!key.ok) throw new Error(key.reason);
  return readManifest(readFileSync(join(files, "manifest.json")), key.value);
}

/** Builds the copy's commit in a folder of its own. */
async function built(name: string, previous?: string): Promise<string> {
  const temp = join(scratch, name);
  await buildForSigning({
    root: repository.root,
    out: join(temp, "build"),
    date: DATE,
    platforms: [hostPlatform()],
    ...(previous !== undefined && { previous }),
  });
  return temp;
}

/** Signs what stands in `temp` with the workflow's script. */
function signed(temp: string): Signed {
  const list = readFileSync(join(temp, "build/list"));
  const { run } = runJob("sign", temp, {
    LIST: digestOf(list).replace("sha256:", ""),
  });
  expectSpawnExit(run, 0);
  const files = join(temp, "build/files");
  const manifest = read(
    files,
    readFileSync(join(files, "release.pub"), "utf8"),
  );
  if (!manifest.ok) throw new Error(manifest.reason);
  return { files, manifest: manifest.value };
}

beforeAll(async () => {
  if (!isRunner) return;
  scratch = mkdtempSync(join(tmpdir(), "jig-release-build-"));
  repository = copiedRepository();
  first = signed(await built("first"));
}, 240_000);

afterAll(() => {
  if (!isRunner) return;
  repository.remove();
  rmSync(scratch, { recursive: true, force: true });
});

const head = (): string => git(repository.root, ["rev-parse", "HEAD"]).trim();

/** Every file of a list by its name, with its digest. */
const digests = ({ parts }: ReleaseManifest) =>
  new Map(
    Object.values(parts).flatMap((part) =>
      part.files.map(({ name, digest }) => [name, digest] as const),
    ),
  );

testScript(
  "the signed list names every part, and only its own key opens it",
  () => {
    const { files, manifest } = first;
    expect(Object.keys(manifest.parts).sort()).toEqual(PARTS);
    expect(manifest.sequence).toBe(1);
    expect(readdirSync(files).sort()).toEqual(
      [...digests(manifest).keys(), "manifest.json", "release.pub"].sort(),
    );
    const other = generateKeyPairSync("ed25519").publicKey;
    const refused = read(
      files,
      other.export({ format: "der", type: "spki" }).toString("base64"),
    );
    expect(refused.ok).toBe(false);
    expect(refused).toMatchObject({
      reason: "the release manifest is signed by another key",
    });
  },
);

testScript("no part of it carries a release's number", () => {
  const version = versionOf({ version: null, commit: head(), changed: false });
  const { parts, products } = first.manifest;
  for (const { version: said } of [
    ...Object.values(parts),
    ...Object.values(products),
  ])
    expect(said).toBe(version);
});

test("the workflow's platforms are the design's", () => {
  expect([...PLATFORMS].sort()).toEqual([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
  ]);
});

testScript(
  "a second build gives the same bytes, whatever the process's file mask",
  async () => {
    const mask = process.umask(0o077);
    try {
      const temp = await built("again");
      expect(readFileSync(join(temp, "build/list"), "utf8")).toBe(
        readFileSync(join(scratch, "first/build/list"), "utf8"),
      );
    } finally {
      process.umask(mask);
    }
  },
  120_000,
);

testScript(
  "after a change to one part, that part alone is built and the others keep their files",
  async () => {
    const before = head();
    appendFileSync(
      join(repository.root, "packages/front/src/main.ts"),
      '\nconsole.debug("changed");\n',
    );
    git(repository.root, ["commit", "-qam", "change the front"]);
    const { files, manifest } = signed(await built("second", first.files));

    expect(manifest.sequence).toBe(2);
    const changed = [...digests(manifest)].filter(
      ([name, digest]) => digests(first.manifest).get(name) !== digest,
    );
    expect(changed.map(([name]) => name)).toEqual(["jig-front.tar"]);
    for (const [name, part] of Object.entries(manifest.parts))
      if (name === "front") expect(part.commit).toBe(head());
      else {
        expect(part).toEqual(first.manifest.parts[name as PartName] as never);
        expect(part.commit).toBe(before);
      }
    // The line that holds the front has the new version, the others keep theirs.
    const { products } = manifest;
    expect(products.hub?.version).toBe(manifest.parts.front?.version as string);
    expect(products.harness).toEqual(first.manifest.products.harness);
    expect(products.plugin).toEqual(first.manifest.products.plugin);
    // The release is whole: every file it names is there.
    for (const name of digests(manifest).keys())
      expect(existsSync(join(files, name))).toBe(true);
  },
  120_000,
);

testScript(
  "an earlier release whose list was changed is refused before anything is built",
  async () => {
    const folder = mkdtempSync(join(scratch, "changed-"));
    for (const name of ["manifest.json", "release.pub"])
      writeFileSync(
        join(folder, name),
        readFileSync(join(first.files, name), "utf8").replace(
          '"sequence":1',
          '"sequence":9',
        ),
      );
    await expect(built("refused", folder)).rejects.toThrow("signature");
    expect(existsSync(join(scratch, "refused"))).toBe(false);
  },
);
