// Attack cases on what a list says: numbers, depth, parts, the hub, signatures, files and addresses.
import { sign } from "node:crypto";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { canonicalJson } from "../../../packages/harness/src/digest.ts";
import {
  manifestText,
  type PartName,
  signedBytes,
} from "../../../packages/harness/src/manifest.ts";
import { folderPart, PART, sampleList, withHub } from "./list-fixture.ts";

import {
  type PlainCase,
  baseFile,
  baseProgram,
  keyId,
  must,
  nested,
  omit,
  otherKeyId,
  otherPair,
  privateKey,
  signBytes,
  signRaw,
  validText,
  withOwnKey,
} from "./list-attack-readers.ts";

function buildMissingFieldCases(): PlainCase[] {
  const cases: PlainCase[] = [];
  const full = withHub(sampleList());

  // Missing top-level manifest fields
  for (const field of [
    "sequence",
    "date",
    "protocolVersion",
    "operations",
    "products",
    "parts",
  ]) {
    cases.push({
      name: `manifest missing ${field}`,
      bytes: signBytes(omit(sampleList(), field)),
      expected: "refuse",
    });
  }

  // Missing required parts
  for (const partName of ["plugin", "jig", "dispatcher"] as const) {
    cases.push({
      name: `part missing: ${partName}`,
      bytes: signBytes({
        ...sampleList(),
        parts: omit(sampleList().parts, partName),
      }),
      expected: "refuse",
    });
  }

  // Missing each field of every part (plugin, jig, dispatcher, hub, dashboard, front, integration)
  const partFields: Record<PartName, readonly string[]> = {
    plugin: [
      "version",
      "commit",
      "bun",
      "firstReleased",
      "tree",
      "files",
      "tools",
      "requires",
    ],
    jig: ["version", "commit", "bun", "firstReleased", "files"],
    dispatcher: ["version", "commit", "bun", "firstReleased", "tree", "files"],
    hub: ["version", "commit", "bun", "firstReleased", "tree", "files"],
    dashboard: ["version", "commit", "bun", "firstReleased", "tree", "files"],
    front: ["version", "commit", "bun", "firstReleased", "tree", "files"],
    integration: ["version", "commit", "bun", "firstReleased", "tree", "files"],
  };
  for (const [partName, fields] of Object.entries(partFields) as [
    PartName,
    readonly string[],
  ][]) {
    for (const field of fields) {
      const basePart = must(full.parts[partName], partName);
      cases.push({
        name: `part ${partName} missing ${field}`,
        bytes: signBytes({
          ...full,
          parts: { ...full.parts, [partName]: omit(basePart, field) },
        }),
        expected: "refuse",
      });
    }
    // Also missing bun.version and bun.revision
    const basePart = must(full.parts[partName], partName);
    for (const bunField of ["version", "revision"] as const) {
      cases.push({
        name: `part ${partName}.bun missing ${bunField}`,
        bytes: signBytes({
          ...full,
          parts: {
            ...full.parts,
            [partName]: { ...basePart, bun: omit(basePart.bun, bunField) },
          },
        }),
        expected: "refuse",
      });
    }
  }

  // Missing each required file field
  for (const field of ["name", "digest", "size"] as const) {
    cases.push({
      name: `file missing ${field}`,
      bytes: signBytes({
        ...sampleList(),
        parts: {
          ...sampleList().parts,
          dispatcher: {
            ...sampleList().parts.dispatcher,
            files: [omit(baseFile, field)],
          },
        },
      }),
      expected: "refuse",
    });
  }

  // Missing product or product.version
  for (const prod of ["plugin", "harness"] as const) {
    cases.push({
      name: `products missing ${prod}`,
      bytes: signBytes({
        ...sampleList(),
        products: omit(sampleList().products, prod),
      }),
      expected: "refuse",
    });
    cases.push({
      name: `products.${prod} missing version`,
      bytes: signBytes({
        ...sampleList(),
        products: {
          ...sampleList().products,
          [prod]: omit(sampleList().products[prod], "version"),
        },
      }),
      expected: "refuse",
    });
  }

  return cases;
}

export const SAID_CASES: readonly PlainCase[] = [
  // --- Numbers: 1.0, 1e0, -0, 2^53 ---
  {
    name: "number spelled 1.0 in sequence",
    bytes: Buffer.from(
      validText.replace('"sequence":3', '"sequence":3.0'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "number spelled 1.0 in protocolVersion",
    bytes: Buffer.from(
      validText.replace('"protocolVersion":1', '"protocolVersion":1.0'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "number spelled 1e0 in protocolVersion",
    bytes: Buffer.from(
      validText.replace('"protocolVersion":1', '"protocolVersion":1e0'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "number spelled -0 in unknown field",
    bytes: Buffer.from(
      signRaw({ ...sampleList(), z: 0 }).replace('"z":0', '"z":-0'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "number 2^53 in sequence",
    bytes: signBytes({ ...sampleList(), sequence: 2 ** 53 }),
    expected: "refuse",
  },
  {
    name: "number 2^53 in file size",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, size: 2 ** 53 }],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "number 2^53 in unknown field",
    bytes: signBytes({ ...sampleList(), big: 2 ** 53 }),
    expected: "refuse",
  },
  {
    name: "number 2^53 - 1 in sequence and file size (max safe integer)",
    bytes: signBytes({
      ...sampleList(),
      sequence: Number.MAX_SAFE_INTEGER,
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, size: Number.MAX_SAFE_INTEGER }],
        },
      },
    }),
    expected: "accept",
  },
  {
    name: "number -(2^53) in unknown field",
    bytes: signBytes({ ...sampleList(), bigNeg: -(2 ** 53) }),
    expected: "refuse",
  },
  {
    name: "fractional number 0.5 in unknown field",
    bytes: signBytes({ ...sampleList(), frac: 0.5 }),
    expected: "refuse",
  },

  // --- Very long and very deep input ---
  {
    name: "long unknown string (256 KiB, signed)",
    bytes: signBytes({ ...sampleList(), pad: "a".repeat(256 * 1024) }),
    expected: "accept",
  },
  {
    name: "deep nesting inside depth limit (30 containers below manifest)",
    bytes: signBytes({ ...sampleList(), deep: nested(29, 1) }),
    expected: "accept",
  },
  {
    name: "deep nesting at/over depth limit (31 containers below manifest -> depth 32)",
    bytes: signBytes({ ...sampleList(), deep: nested(31, 1) }),
    expected: "refuse",
  },
  {
    name: "very deep nesting (5000 arrays)",
    bytes: Buffer.from(`${"[".repeat(5000)}1${"]".repeat(5000)}\n`, "utf8"),
    expected: "refuse",
  },
  {
    name: "url at 2048 ASCII chars (max length)",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [
            {
              ...baseFile,
              url: `https://a.example/${"a".repeat(2048 - "https://a.example/".length)}`,
            },
          ],
        },
      },
    }),
    expected: "accept",
  },
  {
    name: "url at 2049 ASCII chars (over max length)",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [
            {
              ...baseFile,
              url: `https://a.example/${"a".repeat(2049 - "https://a.example/".length)}`,
            },
          ],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "url with astral emoji: 2049 UTF-16 code units, 2048 code points",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [
            {
              ...baseFile,
              url: `https://a.example/${"a".repeat(2029)}😀`,
            },
          ],
        },
      },
    }),
    expected: "refuse",
  },

  // --- __proto__ and constructor as keys ---
  {
    name: "__proto__ key at envelope",
    bytes: Buffer.from(
      validText.replace('"manifest":', '"__proto__":{},"manifest":'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "__proto__ key inside signature",
    bytes: Buffer.from(
      validText.replace('"algorithm":', '"__proto__":1,"algorithm":'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "__proto__ key inside manifest (signed)",
    bytes: signBytes(withOwnKey(sampleList(), "__proto__", { polluted: 1 })),
    expected: "accept",
  },
  {
    name: "__proto__ key inside parts and products (signed)",
    bytes: signBytes({
      ...sampleList(),
      products: withOwnKey(sampleList().products, "__proto__", { x: 1 }),
      parts: withOwnKey(sampleList().parts, "__proto__", { y: 2 }),
    }),
    expected: "accept",
  },
  {
    name: "constructor key at envelope",
    bytes: Buffer.from(
      validText.replace('"manifest":', '"constructor":{},"manifest":'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "constructor key inside manifest, parts, and file (signed)",
    bytes: signBytes({
      ...withOwnKey(sampleList(), "constructor", { x: 1 }),
      parts: {
        ...withOwnKey(sampleList().parts, "constructor", { y: 2 }),
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [withOwnKey(baseFile, "constructor", "z")],
        },
      },
    }),
    expected: "accept",
  },

  // --- Missing parts & each part without one field ---
  ...buildMissingFieldCases(),

  // --- Hub parts without `hub` and the other way round ---
  {
    name: "hub parts and products.hub without manifest.hub",
    bytes: signBytes(omit(withHub(sampleList()), "hub")),
    expected: "refuse",
  },
  {
    name: "manifest.hub without hub parts or products.hub",
    bytes: signBytes({
      ...sampleList(),
      hub: { databaseForm: 14, oldestRelease: 2 },
    }),
    expected: "refuse",
  },
  {
    name: "manifest.hub and products.hub without hub parts",
    bytes: signBytes({
      ...sampleList(),
      products: { ...sampleList().products, hub: { version: PART.version } },
      hub: { databaseForm: 14, oldestRelease: 2 },
    }),
    expected: "refuse",
  },
  {
    name: "hub parts and manifest.hub without products.hub",
    bytes: signBytes({
      ...withHub(sampleList()),
      products: omit(withHub(sampleList()).products, "hub"),
    }),
    expected: "refuse",
  },
  {
    name: "products.hub alone without hub parts or manifest.hub",
    bytes: signBytes({
      ...sampleList(),
      products: { ...sampleList().products, hub: { version: PART.version } },
    }),
    expected: "refuse",
  },
  {
    name: "only one hub part (parts.hub) without the other three",
    bytes: signBytes({
      ...sampleList(),
      parts: { ...sampleList().parts, hub: folderPart("hub") },
    }),
    expected: "refuse",
  },
  {
    name: "manifest.hub missing databaseForm",
    bytes: signBytes({
      ...withHub(sampleList()),
      hub: { oldestRelease: 2 },
    }),
    expected: "refuse",
  },
  {
    name: "manifest.hub missing oldestRelease",
    bytes: signBytes({
      ...withHub(sampleList()),
      hub: { databaseForm: 14 },
    }),
    expected: "refuse",
  },

  // --- Another number of the format ---
  {
    name: "format v1",
    bytes: Buffer.from(
      `${canonicalJson({
        schema: "jig-release-manifest/v1",
        manifest: {},
        signature: {
          algorithm: "ed25519",
          keyId,
          value: `${"A".repeat(86)}==`,
        },
      })}\n`,
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "format v3 (signed for v3)",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(
        null,
        Buffer.from(`jig-release-manifest/v3\n${canonicalJson(m)}`, "utf8"),
        privateKey,
      ).toString("base64");
      return Buffer.from(
        `${canonicalJson({ schema: "jig-release-manifest/v3", manifest: m, signature: { algorithm: "ed25519", keyId, value: sig } })}\n`,
        "utf8",
      );
    })(),
    expected: "refuse",
  },
  {
    name: "format v0",
    bytes: Buffer.from(validText.replace("manifest/v2", "manifest/v0"), "utf8"),
    expected: "refuse",
  },
  {
    name: "format v02 (leading zero)",
    bytes: Buffer.from(
      validText.replace("manifest/v2", "manifest/v02"),
      "utf8",
    ),
    expected: "refuse",
  },

  // --- Signature over other bytes ---
  {
    name: "signature over canonical manifest without schema prefix",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(
        null,
        Buffer.from(canonicalJson(m), "utf8"),
        privateKey,
      ).toString("base64");
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature over v1 prefix instead of v2",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(
        null,
        Buffer.from(`jig-release-manifest/v1\n${canonicalJson(m)}`, "utf8"),
        privateKey,
      ).toString("base64");
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature over a different manifest (sequence 4 vs 3)",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(
        null,
        signedBytes({ ...m, sequence: 4 }),
        privateKey,
      ).toString("base64");
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature over empty bytes",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(null, Buffer.alloc(0), privateKey).toString("base64");
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature over signedBytes with trailing newline",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(
        null,
        Buffer.concat([signedBytes(m), Buffer.from("\n")]),
        privateKey,
      ).toString("base64");
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },

  // --- Another key's id with the right signature (and vice versa) ---
  {
    name: "another keyId paired with the trusted key's valid signature",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(null, signedBytes(m), privateKey).toString("base64");
      return Buffer.from(
        manifestText(m, { keyId: otherKeyId, value: sig }),
        "utf8",
      );
    })(),
    expected: "refuse",
  },
  {
    name: "trusted keyId paired with another key's signature",
    bytes: (() => {
      const m = sampleList();
      const sig = sign(null, signedBytes(m), otherPair.privateKey).toString(
        "base64",
      );
      return Buffer.from(manifestText(m, { keyId, value: sig }), "utf8");
    })(),
    expected: "refuse",
  },

  // --- Signature with other base64 spelling ---
  {
    name: "signature base64 with non-canonical unused padding bits",
    bytes: (() => {
      const parsed = JSON.parse(validText);
      const val: string = parsed.signature.value;
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const idx = alphabet.indexOf(must(val[85], "sig char 85"));
      // Toggle lowest bit (unused trailing bit in 64-byte base64)
      const alt = `${val.slice(0, 85)}${must(alphabet[idx ^ 1], "alt char")}==`;
      return Buffer.from(validText.replace(val, alt), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature base64 without == padding",
    bytes: (() => {
      const val: string = JSON.parse(validText).signature.value;
      return Buffer.from(validText.replace(val, val.slice(0, -2)), "utf8");
    })(),
    expected: "refuse",
  },
  {
    name: "signature base64 with URL-safe alphabet (- or _)",
    bytes: (() => {
      // Find a manifest whose signature contains '+' or '/'
      for (let seq = 1; seq < 200; seq += 1) {
        const t = signRaw(sampleList({ sequence: seq }));
        const val: string = JSON.parse(t).signature.value;
        if (val.includes("+") || val.includes("/")) {
          const urlSafe = val.replaceAll("+", "-").replaceAll("/", "_");
          return Buffer.from(t.replace(val, urlSafe), "utf8");
        }
      }
      throw new Defect("no signature with + or / found");
    })(),
    expected: "refuse",
  },
  {
    name: "signature base64 with embedded newline",
    bytes: (() => {
      const val: string = JSON.parse(validText).signature.value;
      const wrapped = `${val.slice(0, 40)}\\n${val.slice(40)}`;
      return Buffer.from(validText.replace(val, wrapped), "utf8");
    })(),
    expected: "refuse",
  },

  // --- Empty list of files ---
  ...(["plugin", "jig", "dispatcher"] as const).map(
    (partName): PlainCase => ({
      name: `empty files list on ${partName}`,
      bytes: signBytes({
        ...sampleList(),
        parts: {
          ...sampleList().parts,
          [partName]: { ...sampleList().parts[partName], files: [] },
        },
      }),
      expected: "refuse",
    }),
  ),
  {
    name: "empty files list on hub part",
    bytes: signBytes({
      ...withHub(sampleList()),
      parts: {
        ...withHub(sampleList()).parts,
        hub: {
          ...must(withHub(sampleList()).parts.hub, "hub part"),
          files: [],
        },
      },
    }),
    expected: "refuse",
  },

  // --- Platform twice & folder part file-platform rules ---
  {
    name: "jig with same platform twice",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        jig: {
          ...sampleList().parts.jig,
          files: [baseProgram, { ...baseProgram, name: "jig-linux-x64-alt" }],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "jig with a file lacking platform",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        jig: {
          ...sampleList().parts.jig,
          files: [omit(baseProgram, "platform")],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "folder part (dispatcher) with only a platform-tagged file",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, platform: "linux-x64" }],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "folder part (dispatcher) with extra platform-tagged file beside its tar",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [
            { ...baseFile, name: "decoy-linux", platform: "linux-x64" },
            baseFile,
          ],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "folder part (dispatcher) with extra platform-tagged file behind its tar",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [
            baseFile,
            { ...baseFile, name: "decoy-linux", platform: "linux-x64" },
          ],
        },
      },
    }),
    expected: "refuse",
  },

  // --- File name with slash, .., or control character ---
  ...[
    ["slash", "sub/jig-dispatcher.tar"],
    ["leading slash", "/jig-dispatcher.tar"],
    ["backslash", "sub\\jig-dispatcher.tar"],
    ["parent traversal ..", "../jig-dispatcher.tar"],
    ["embedded ..", "a/../b"],
    ["dot-dot", ".."],
    ["NUL control char", "jig\x00.tar"],
    ["newline control char", "jig\n.tar"],
    ["CR control char", "jig\r.tar"],
    ["tab control char", "jig\t.tar"],
    ["DEL control char", "jig\x7f.tar"],
    ["manifest.json", "manifest.json"],
  ].map(
    ([label, name]): PlainCase => ({
      name: `file name with ${label}`,
      bytes: signBytes({
        ...sampleList(),
        parts: {
          ...sampleList().parts,
          dispatcher: {
            ...sampleList().parts.dispatcher,
            files: [{ ...baseFile, name }],
          },
        },
      }),
      expected: "refuse",
    }),
  ),

  // --- Address that isn't https (and control chars in URL) ---
  ...[
    ["http non-loopback", "http://files.example/jig-dispatcher.tar"],
    ["http localhost", "http://localhost/jig-dispatcher.tar"],
    ["http 0.0.0.0", "http://0.0.0.0/jig-dispatcher.tar"],
    ["http IPv4-mapped IPv6 loopback", "http://[::ffff:127.0.0.1]/x"],
    ["ftp scheme", "ftp://files.example/jig-dispatcher.tar"],
    ["file scheme", "file:///etc/passwd"],
    ["javascript scheme", "javascript:alert(1)"],
    ["data scheme", "data:text/plain,hello"],
    ["https with userinfo", "https://user:pass@files.example/x"],
    ["https with fragment", "https://files.example/x#frag"],
    // `new URL` drops these characters, so it alone would accept them.
    ["https with embedded LF in scheme", "ht\ntps://files.example/x"],
    ["https with leading NUL control char", "\x00https://files.example/x"],
    ["https with trailing CRLF", "https://files.example/x\r\n"],
    ["https with embedded TAB in host", "https://files.exa\tmple/x"],
  ].map(
    ([label, url]): PlainCase => ({
      name: `file url: ${label}`,
      bytes: signBytes({
        ...sampleList(),
        parts: {
          ...sampleList().parts,
          dispatcher: {
            ...sampleList().parts.dispatcher,
            files: [{ ...baseFile, url }],
          },
        },
      }),
      expected: "refuse",
    }),
  ),
];
