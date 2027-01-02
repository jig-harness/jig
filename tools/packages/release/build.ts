// Scope: what the release workflow's `build` job runs
// (.github/workflows/release-build.yml): every part of a release, for every
// platform, built from this checkout's commit without a release's number, and
// the unsigned list that names the files. Given an earlier release, only the
// parts that changed since are built, and its other files are taken over. It
// signs nothing: the job that holds the key runs none of this.
//
//   bun tools/packages/release/build.ts --date <YYYY-MM-DD> --out <directory> \
//     [--previous <an earlier release's folder>]
//
// It writes `<out>/files/`, a folder as `jig install` reads it less its
// signature, and `<out>/list`, the exact bytes that are signed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { canonicalJson } from "../../../packages/harness/src/digest.ts";
import {
  type PartName,
  readManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import { TOOL_IDS } from "../../../packages/harness/src/tools.ts";
import { ReleaseError } from "../harness/compile.ts";
import { type Earlier, makeUnsignedRelease } from "../harness/release.ts";

const USAGE =
  "usage: bun tools/packages/release/build.ts --date <YYYY-MM-DD> --out <directory> [--previous <folder>]";

/** What `jig` is built for (design/releases.md#platforms). */
export const PLATFORMS = [
  "linux-x64",
  "linux-arm64",
  "darwin-x64",
  "darwin-arm64",
] as const;

/** The release in `folder`, when its list is whole and signed by the key beside it. */
function earlierRelease(folder: string): Earlier {
  const key = trustedKey(readFileSync(join(folder, "release.pub"), "utf8"));
  if (!key.ok) throw new ReleaseError(key.reason);
  const manifest = readManifest(
    readFileSync(join(folder, "manifest.json")),
    key.value,
  );
  if (!manifest.ok) throw new ReleaseError(manifest.reason);
  return { manifest: manifest.value, folder };
}

/** Builds the release of the checkout at `root` into `out`. */
export async function buildForSigning(request: {
  readonly root: string;
  readonly out: string;
  readonly date: string;
  readonly previous?: string;
  readonly platforms?: readonly string[];
}): Promise<void> {
  const { root, out, date, platforms = PLATFORMS } = request;
  const previous =
    request.previous === undefined
      ? undefined
      : earlierRelease(request.previous);
  mkdirSync(out, { recursive: true });
  const manifest = await makeUnsignedRelease({
    root,
    out: join(out, "files"),
    sequence: (previous?.manifest.sequence ?? 0) + 1,
    date,
    tools: TOOL_IDS,
    platforms,
    numbered: {
      versions: {},
      isDevelopment: true,
      ...(previous && { previous }),
    },
  });
  writeFileSync(join(out, "list"), canonicalJson(manifest));
  for (const [name, part] of Object.entries(manifest.parts)) {
    const isKept =
      previous?.manifest.parts[name as PartName]?.commit === part.commit;
    const built = isKept ? ", from the earlier build" : "";
    for (const file of part.files)
      console.log(`${file.digest}  ${file.name} (${name}${built})`);
  }
}

if (import.meta.main)
  cli(async () => {
    const { values } = strictOptions(
      {
        options: {
          date: { type: "string" },
          out: { type: "string" },
          previous: { type: "string" },
        },
      },
      USAGE,
    );
    if (!values.date || !values.out) throw new ReleaseError(USAGE);
    const root = resolve(import.meta.dir, "../../..");
    const out = resolve(values.out);
    const previous = values.previous && resolve(values.previous);
    // Bun writes a module's path into a bundle as seen from the working folder.
    process.chdir(root);
    await buildForSigning({
      root,
      out,
      date: values.date,
      ...(previous && { previous }),
    });
    return 0;
  });
