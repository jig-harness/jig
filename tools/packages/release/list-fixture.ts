// Scope: a small release list for tests that build nothing. Its signature is
// made with a key of the test's own.
import type {
  ReleasedFile,
  ReleaseManifest,
} from "../../../packages/harness/src/manifest.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { operations } from "../../../packages/harness/src/operations.ts";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

/** What every part of the list says, less its files. */
export const PART = {
  version: "0.500.0",
  commit: COMMIT,
  bun: { version: "1.5.0", revision: COMMIT },
  firstReleased: "2027-01-15",
};

const archiveNamed = (name: string): ReleasedFile => ({
  name,
  digest: digestOf(name),
  size: 1024,
});

/** A part that is a folder. */
export const folderPart = (name: string) => ({
  ...PART,
  tree: digestOf(`the folder of ${name}`),
  files: [archiveNamed(`jig-${name}.tar`)],
});

/** The program for `platform`, whose bytes are `program`. */
export const programNamed = (
  platform: string,
  program: string,
): ReleasedFile => ({
  name: `jig-${platform}`,
  platform,
  digest: digestOf(program),
  size: Buffer.byteLength(program),
});

/** A list without a hub, whose one program runs on `platform`. */
export function sampleList({
  sequence = 3,
  platform = "linux-x64",
  program = "a harness",
  tree = digestOf("a plugin"),
  tools = ["claude-code"],
}: {
  sequence?: number;
  platform?: string;
  program?: string;
  /** The digest of the plugin's folder. */
  tree?: string;
  tools?: readonly string[];
} = {}): ReleaseManifest {
  return {
    sequence,
    date: "2027-01-15",
    protocolVersion: 1,
    operations: operations(),
    products: {
      plugin: { version: PART.version },
      harness: { version: PART.version },
    },
    parts: {
      plugin: {
        ...folderPart("plugin"),
        tree,
        tools,
        requires: ["harness.handshake"],
      },
      jig: { ...PART, files: [programNamed(platform, program)] },
      dispatcher: folderPart("dispatcher"),
    },
  };
}

/** The list with a hub, everything that belongs to one included. */
export const withHub = (list: ReleaseManifest): ReleaseManifest => ({
  ...list,
  products: { ...list.products, hub: { version: PART.version } },
  parts: {
    ...list.parts,
    hub: folderPart("hub"),
    dashboard: folderPart("dashboard"),
    front: folderPart("front"),
    integration: folderPart("integration"),
  },
  hub: { databaseForm: 14, oldestRelease: 2 },
});
