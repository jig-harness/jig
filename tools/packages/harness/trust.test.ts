// The trust chain without the program: which files are believed, which
// manifests, which records and which plugin trees.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  canonicalJson,
  digestOf,
} from "../../../packages/harness/src/digest.ts";
import {
  readManifest,
  type ReleaseManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import {
  type InstallationRecord,
  jigHome,
  parseRecord,
  recordText,
} from "../../../packages/harness/src/record.ts";
import type { Outcome } from "../../../packages/harness/src/refusal.ts";
import { readTrusted } from "../../../packages/harness/src/trusted-file.ts";
import { signedManifest } from "./release.ts";

const reasonOf = (outcome: Outcome<unknown>): string =>
  outcome.ok ? "accepted" : `${outcome.code}: ${outcome.reason}`;

let scratch: string;
beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-trust-")));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A new directory under the scratch one. */
const dir = (name: string): string => {
  const path = join(scratch, name);
  mkdirSync(path, { recursive: true });
  return path;
};

describe.skipIf(
  skipsOnWindows("file-system", "the rules read POSIX owners, modes and links"),
)("a trusted file", () => {
  const read = (path: string, cwd = dir("elsewhere")) =>
    readTrusted(path, "the record", { cwd, uid: process.getuid?.() });
  const file = (where: string, mode = 0o600): string => {
    const path = join(dir(where), "record.json");
    writeFileSync(path, "contents");
    chmodSync(path, mode);
    return path;
  };

  test("is read when it is the user's own", () => {
    const outcome = read(file("own"));
    expect(outcome.ok && outcome.value.toString()).toBe("contents");
  });

  test.each<[string, () => Outcome<Buffer>, string]>([
    ["a relative path", () => read("record.json"), "no absolute path"],
    [
      "a missing file",
      () => read(join(scratch, "none")),
      "cannot be read (ENOENT)",
    ],
    ["a directory", () => read(dir("a-directory")), "not a regular file"],
    [
      "a group-writable file",
      () => read(file("group", 0o620)),
      "written by its group",
    ],
    [
      "a file anyone can write",
      () => read(file("others", 0o602)),
      "written by its group",
    ],
    [
      "a link",
      () => {
        const target = file("target");
        const link = join(dir("linked"), "record.json");
        symlinkSync(target, link);
        return read(link);
      },
      "is a symbolic link",
    ],
    [
      "a file in a checkout",
      () => {
        dir("checkout/.git");
        return read(file("checkout/deep/inside"));
      },
      "inside a repository checkout",
    ],
    [
      "a file in a checkout reached through a linked directory",
      () => {
        dir("hidden/.git");
        file("hidden/state");
        symlinkSync(join(scratch, "hidden/state"), join(scratch, "open-door"));
        return read(join(scratch, "open-door", "record.json"));
      },
      "inside a repository checkout",
    ],
    [
      "a file below the directory the caller works in",
      () => read(file("work/state"), join(scratch, "work")),
      "inside the current working directory",
    ],
    [
      "another user's file",
      () =>
        readTrusted(file("other-user"), "the record", {
          cwd: dir("elsewhere"),
          uid: (process.getuid?.() ?? 0) + 1,
        }),
      "belongs to another user",
    ],
  ])("%s is refused", (_name, outcome, reason) => {
    expect(reasonOf(outcome())).toContain(reason);
  });
});

describe("a release manifest", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const build = digestOf("a harness");
  const manifest: ReleaseManifest = {
    sequence: 3,
    protocolVersion: 1,
    harness: {
      version: "0.1.0",
      operations: ["harness.handshake"],
      builds: [{ platform: "linux-x64", digest: build }],
    },
    tools: [
      {
        id: "claude-code",
        pluginVersion: "0.1.0",
        pluginDigest: digestOf("a plugin"),
        requires: ["harness.handshake"],
      },
    ],
  };
  const readBytes = (bytes: Uint8Array) => {
    const key = trustedKey(der.toString("base64"));
    return key.ok ? readManifest(bytes, key.value) : key;
  };
  const read = (text: string) => readBytes(Buffer.from(text));
  const signed = (
    edit: Partial<ReleaseManifest> = {},
    key: KeyObject = privateKey,
  ): string => signedManifest({ ...manifest, ...edit }, key);

  test("is believed when the trusted key signed it", () => {
    expect(read(signed())).toEqual({ ok: true, value: manifest });
    // Only the contents are signed, not how the file is laid out.
    expect(read(JSON.stringify(JSON.parse(signed()))).ok).toBe(true);
  });

  test.each<[string, () => string, string]>([
    [
      "altered after signing",
      () => signed().replace('"sequence": 3', '"sequence": 9'),
      "signature is wrong",
    ],
    [
      "signed by another key",
      () => signed({}, generateKeyPairSync("ed25519").privateKey),
      "signed by another key",
    ],
    [
      "with an unknown key",
      () => signed().replace('"schema"', '"extra": 1, "schema"'),
      "an unknown key",
    ],
    [
      "of another schema",
      () => signed().replace("manifest/v1", "manifest/v2"),
      "not valid at manifest.schema",
    ],
    ["that is not JSON", () => "{", "not valid at manifest (not JSON)"],
    [
      "that opens with a byte order mark",
      () => `\ufeff${signed()}`,
      "not valid at manifest (not JSON)",
    ],
    [
      "for another protocol",
      () => signed({ protocolVersion: 2 }),
      "speaks protocol 2",
    ],
    [
      "of sequence zero",
      () => signed({ sequence: 0 }),
      "not valid at manifest.manifest.sequence",
    ],
    [
      "whose tool needs an operation it lacks",
      () =>
        signed({
          tools: manifest.tools.map((t) => ({
            ...t,
            requires: ["owner.duty"],
          })),
        }),
      "needs an operation the release does not have",
    ],
    [
      "that promises an operation this harness lacks",
      () =>
        signed({
          harness: { ...manifest.harness, operations: ["harness.teleport"] },
        }),
      "does not implement",
    ],
    [
      "that names a tool twice",
      () => signed({ tools: [...manifest.tools, ...manifest.tools] }),
      "twice",
    ],
  ])("%s is refused", (_name, text, reason) => {
    const told = reasonOf(read(text()));
    expect(told).toStartWith("version-incompatible: ");
    expect(told).toContain(reason);
  });

  test("bytes that are not UTF-8 are refused, not read as something near", () => {
    const bytes = Buffer.concat([Buffer.from(signed()), Buffer.from([0xff])]);
    expect(reasonOf(readBytes(bytes))).toContain("is not UTF-8");
  });

  test("a key that is not Ed25519, or is padded with anything, is not trusted", () => {
    const { publicKey: other } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    const text = other
      .export({ format: "der", type: "spki" })
      .toString("base64");
    expect(reasonOf(trustedKey(text))).toContain("not an Ed25519 public key");
    expect(trustedKey("not a key").ok).toBe(false);
    expect(
      trustedKey(Buffer.concat([der, Buffer.from("x")]).toString("base64")).ok,
    ).toBe(false);
    const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
    expect(trustedKey(pem).ok).toBe(true);
  });

  test("canonical JSON sorts keys at every depth and keeps lists in order", () => {
    expect(canonicalJson({ b: [2, { d: 1, c: "x" }], a: null })).toBe(
      '{"a":null,"b":[2,{"c":"x","d":1}]}',
    );
  });
});

describe("an installation record", () => {
  const record: InstallationRecord = {
    schema: "jig-harness-installation/v1",
    sequence: 3,
    harness: { path: "/opt/jig", digest: digestOf("a"), version: "0.1.0" },
    manifest: { path: "/opt/manifest.json", digest: digestOf("b") },
    trustedKey: "AAAA",
    tools: [
      {
        id: "codex",
        pluginRoot: "/opt/plugin",
        program: "/opt/codex",
        programDigest: digestOf("c"),
      },
    ],
    programs: { git: "/usr/bin/git" },
    forges: [{ host: "github.com", apiBase: "https://api.github.com" }],
  };
  const read = (edit: Record<string, unknown>) =>
    parseRecord(JSON.stringify({ ...record, ...edit }));
  const forge = (apiBase: string) =>
    read({ forges: [{ host: "github.com", apiBase }] });

  test("is read back as it was written", () => {
    expect(parseRecord(recordText(record))).toEqual({
      ok: true,
      value: record,
    });
    expect(forge("http://127.0.0.1:8080").ok).toBe(true);
    expect(forge("http://[::1]:8080").ok).toBe(true);
  });

  test.each<[string, Outcome<unknown>, string]>([
    ["an unknown key", read({ extra: 1 }), "installation (an unknown key)"],
    [
      "a relative program",
      read({ programs: { git: "git" } }),
      "installation.programs.git",
    ],
    [
      "a plain address elsewhere",
      forge("http://forge.example"),
      "forges[0].apiBase",
    ],
    [
      "a name for a loopback address",
      forge("http://localhost:1"),
      "forges[0].apiBase",
    ],
    [
      "an address with a credential",
      forge("https://a:b@forge.example"),
      "forges[0].apiBase",
    ],
    [
      "a tool twice",
      read({ tools: [...record.tools, ...record.tools] }),
      "twice",
    ],
    [
      "an unknown tool",
      read({ tools: [{ ...record.tools[0], id: "other" }] }),
      "tools[0].id",
    ],
  ])("with %s is refused", (_name, outcome, at) => {
    expect(reasonOf(outcome)).toContain(at);
  });

  test("reads the dependency directories it names and omits none it was not given", () => {
    const named = { ...record, dependencyDirs: ["node_modules", ".venv"] };
    expect(parseRecord(recordText(named))).toEqual({ ok: true, value: named });
    expect(recordText(record)).not.toContain("dependencyDirs");
  });

  test.each([
    ["a path", ["a/b"]],
    ["a parent", [".."]],
    ["the current directory", ["."]],
    ["the git directory in any letter case", [".Git"]],
    ["a name with a space", ["a b"]],
    ["a name too long", ["a".repeat(65)]],
    ["an empty name", [""]],
    ["a name twice", ["node_modules", "node_modules"]],
  ])("with %s as a dependency directory is refused", (_name, dirs) => {
    expect(reasonOf(read({ dependencyDirs: dirs }))).toMatch(
      /dependencyDirs|twice/,
    );
  });

  test("sits in JIG_HOME when that is set to something", () => {
    expect(jigHome("/state/jig")).toBe("/state/jig");
    expect(jigHome("  ")).toEndWith(".jig");
    expect(jigHome(undefined)).toEndWith(".jig");
  });
});

describe.skipIf(
  skipsOnWindows("file-system", "the cases make links and unreadable files"),
)("a plugin tree", () => {
  /** A tree with these files. */
  const tree = (name: string, files: Record<string, string>): string => {
    const root = dir(name);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return root;
  };
  const FILES = { "b.md": "B", "a/z.md": "Z", "a.md": "A" };

  test("has the digest of its files' paths and contents in byte order", () => {
    const lines = ["a.md", "a/z.md", "b.md"].map((path) => {
      const contents = digestOf(FILES[path as keyof typeof FILES]).slice(7);
      return `${path}\0${contents}\n`;
    });
    expect(pluginTreeDigest(tree("plain", FILES))).toEqual({
      ok: true,
      value: digestOf(lines.join("")),
    });
  });

  test.each<[string, Record<string, string>]>([
    ["another byte", { ...FILES, "b.md": "C" }],
    ["another name", { "b.md": "B", "a/y.md": "Z", "a.md": "A" }],
    ["one more file", { ...FILES, "c.md": "" }],
  ])("%s changes it", (name, files) => {
    const of = (root: string) => reasonOrValue(pluginTreeDigest(root));
    expect(of(tree(`changed ${name}`, files))).not.toBe(
      of(tree("unchanged", FILES)),
    );
  });

  const reasonOrValue = (outcome: Outcome<string>): string =>
    outcome.ok ? outcome.value : outcome.reason;

  test("what Claude Code notes at the top of a plugin in use does not change it, and the same names deeper do", () => {
    const untouched = reasonOrValue(pluginTreeDigest(tree("noted", FILES)));
    const noted = tree("noted", { ".in_use/4711": "", ".orphaned_at": "1" });
    expect(reasonOrValue(pluginTreeDigest(noted))).toBe(untouched);
    for (const path of ["a/.in_use/4711", "a/.orphaned_at", ".in_user"])
      expect(
        reasonOrValue(
          pluginTreeDigest(tree(`deeper ${path}`, { ...FILES, [path]: "" })),
        ),
      ).not.toBe(untouched);
  });

  test("a link anywhere in it is refused, even to a file of the tree", () => {
    const root = tree("with-link", FILES);
    symlinkSync(join(root, "a.md"), join(root, "a", "link.md"));
    expect(reasonOf(pluginTreeDigest(root))).toContain(
      "a/link.md, which is neither a file nor a directory",
    );
    symlinkSync(root, join(scratch, "linked-root"));
    expect(pluginTreeDigest(join(scratch, "linked-root")).ok).toBe(false);
  });
});
