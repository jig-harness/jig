// Attack cases on how a list is written: unknown fields, keys, spaces, bytes and letters.
import { canonicalJson } from "../../../packages/harness/src/digest.ts";
import { MANIFEST_SCHEMA } from "../../../packages/harness/src/manifest.ts";
import { sampleList, withHub } from "./list-fixture.ts";

import {
  type PlainCase,
  baseFile,
  must,
  signBytes,
  signRaw,
  validHubText,
  validText,
  withOwnKey,
} from "./list-attack-readers.ts";

export const WRITTEN_CASES: readonly PlainCase[] = [
  // Baseline valid lists
  {
    name: "valid list without hub",
    bytes: Buffer.from(validText, "utf8"),
    expected: "accept",
  },
  {
    name: "valid list with hub",
    bytes: Buffer.from(validHubText, "utf8"),
    expected: "accept",
  },

  // --- Unknown fields at every depth ---
  {
    name: "unknown field at envelope top level",
    bytes: Buffer.from(
      validText.replace('"schema":', '"extra":1,"schema":'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "unknown field inside signature",
    bytes: Buffer.from(
      validText.replace('"keyId":', '"extra":1,"keyId":'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "unknown field at manifest top level (signed)",
    bytes: signBytes({ ...sampleList(), futureFlag: { a: [1, true, null] } }),
    expected: "accept",
  },
  {
    name: "unknown field at manifest top level added after signing (sorted position)",
    bytes: Buffer.from(
      validText.replace('"sequence":3', '"sequence":3,"sequencf":1'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "unknown field inside products.plugin (signed)",
    bytes: signBytes({
      ...sampleList(),
      products: {
        ...sampleList().products,
        plugin: { ...sampleList().products.plugin, note: "ok" },
      },
    }),
    expected: "accept",
  },
  {
    name: "unknown field inside parts (unknown part, signed)",
    bytes: signBytes({
      ...sampleList(),
      parts: { ...sampleList().parts, futurePart: { anything: [1, 2] } },
    }),
    expected: "accept",
  },
  {
    name: "unknown field inside parts.jig (signed)",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        jig: { ...sampleList().parts.jig, extra: "v" },
      },
    }),
    expected: "accept",
  },
  {
    name: "unknown field inside parts.jig.bun (signed)",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        jig: {
          ...sampleList().parts.jig,
          bun: { ...sampleList().parts.jig.bun, target: "linux" },
        },
      },
    }),
    expected: "accept",
  },
  {
    name: "unknown field inside file entry (signed)",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, sha512: "ignored" }],
        },
      },
    }),
    expected: "accept",
  },
  {
    name: "unknown field inside hub metadata (signed)",
    bytes: signBytes({
      ...withHub(sampleList()),
      hub: { ...must(withHub(sampleList()).hub, "hub"), future: 1 },
    }),
    expected: "accept",
  },

  // --- Unknown product ---
  {
    name: "unknown product with version (signed)",
    bytes: signBytes({
      ...sampleList(),
      products: { ...sampleList().products, cli: { version: "1.0.0" } },
    }),
    expected: "accept",
  },
  {
    name: "unknown product with arbitrary value and huge actionRelease (signed)",
    bytes: signBytes({
      ...sampleList(),
      products: {
        ...sampleList().products,
        cli: { version: "not-semver", actionRelease: 999999 },
      },
    }),
    expected: "accept",
  },

  // --- A key twice ---
  {
    name: "duplicate key at envelope (schema twice)",
    bytes: Buffer.from(
      validText.replace(
        `"schema":"${MANIFEST_SCHEMA}"`,
        `"schema":"${MANIFEST_SCHEMA}","schema":"${MANIFEST_SCHEMA}"`,
      ),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "duplicate key in manifest (sequence twice, different value)",
    bytes: Buffer.from(
      validText.replace('"sequence":3', '"sequence":9,"sequence":3'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "duplicate key in manifest (sequence twice, identical value)",
    bytes: Buffer.from(
      validText.replace('"sequence":3', '"sequence":3,"sequence":3'),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "duplicate key in signature (algorithm twice)",
    bytes: Buffer.from(
      validText.replace(
        '"algorithm":"ed25519"',
        '"algorithm":"ed25519","algorithm":"ed25519"',
      ),
      "utf8",
    ),
    expected: "refuse",
  },

  // --- Another order of keys ---
  {
    name: "envelope keys out of canonical order",
    bytes: Buffer.from(
      `${JSON.stringify({
        signature: JSON.parse(validText).signature,
        manifest: JSON.parse(validText).manifest,
        schema: MANIFEST_SCHEMA,
      })}\n`,
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "manifest keys out of canonical order",
    bytes: Buffer.from(
      validText.replace(
        '"date":"2027-01-15","operations":',
        '"operations":' +
          JSON.stringify(sampleList().operations) +
          ',"date":"2027-01-15","__drop":',
      ),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "signature keys out of canonical order",
    bytes: (() => {
      const parsed = JSON.parse(validText);
      const { algorithm, keyId: kid, value } = parsed.signature;
      const reordered = `{"manifest":${canonicalJson(parsed.manifest)},"schema":"${MANIFEST_SCHEMA}","signature":{"value":${JSON.stringify(value)},"keyId":${JSON.stringify(kid)},"algorithm":${JSON.stringify(algorithm)}}}\n`;
      return Buffer.from(reordered, "utf8");
    })(),
    expected: "refuse",
  },

  // --- Spaces and newlines ---
  {
    name: "spaces after colons",
    bytes: Buffer.from(validText.replaceAll('":', '": '), "utf8"),
    expected: "refuse",
  },
  {
    name: "leading space before opening brace",
    bytes: Buffer.from(` ${validText}`, "utf8"),
    expected: "refuse",
  },
  {
    name: "trailing space before newline",
    bytes: Buffer.from(`${validText.trimEnd()} \n`, "utf8"),
    expected: "refuse",
  },
  {
    name: "CRLF line ending",
    bytes: Buffer.from(`${validText.trimEnd()}\r\n`, "utf8"),
    expected: "refuse",
  },
  {
    name: "missing trailing newline",
    bytes: Buffer.from(validText.trimEnd(), "utf8"),
    expected: "refuse",
  },
  {
    name: "extra trailing newline",
    bytes: Buffer.from(`${validText}\n`, "utf8"),
    expected: "refuse",
  },

  // --- Byte order marks ---
  {
    name: "UTF-8 BOM prefix",
    bytes: Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(validText, "utf8"),
    ]),
    expected: "refuse",
  },
  {
    name: "UTF-16LE BOM prefix",
    bytes: Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(validText, "utf8"),
    ]),
    expected: "refuse",
  },
  {
    name: "UTF-16BE BOM prefix",
    bytes: Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from(validText, "utf8"),
    ]),
    expected: "refuse",
  },

  // --- Non-UTF-8 bytes ---
  {
    name: "non-UTF-8 lone continuation byte 0x80",
    bytes: Buffer.concat([
      Buffer.from('{"manifest":{"bad":"', "ascii"),
      Buffer.from([0x80]),
      Buffer.from('"}}\n', "ascii"),
    ]),
    expected: "refuse",
  },
  {
    name: "non-UTF-8 byte 0xFF inside signed text",
    bytes: (() => {
      const buf = Buffer.from(signRaw({ ...sampleList(), note: "A" }), "utf8");
      const at = buf.indexOf(Buffer.from('"note":"A"'));
      buf[at + 8] = 0xff;
      return buf;
    })(),
    expected: "refuse",
  },
  {
    name: "non-UTF-8 overlong slash 0xC0 0xAF",
    bytes: Buffer.concat([
      Buffer.from('{"manifest":{"x":"', "ascii"),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('"}}\n', "ascii"),
    ]),
    expected: "refuse",
  },
  {
    name: "non-UTF-8 raw surrogate sequence 0xED 0xA0 0x80",
    bytes: Buffer.concat([
      Buffer.from('{"manifest":{"x":"', "ascii"),
      Buffer.from([0xed, 0xa0, 0x80]),
      Buffer.from('"}}\n', "ascii"),
    ]),
    expected: "refuse",
  },
  {
    name: "non-UTF-8 truncated multi-byte 0xE2 0x82",
    bytes: Buffer.concat([
      Buffer.from('{"manifest":{"x":"', "ascii"),
      Buffer.from([0xe2, 0x82]),
      Buffer.from('"}}\n', "ascii"),
    ]),
    expected: "refuse",
  },

  // --- Half surrogates and Unicode normal forms in names and keys ---
  {
    name: "escaped lone high surrogate in unknown key and value (signed, canonical lowercase)",
    bytes: signBytes(withOwnKey(sampleList(), "\ud800", "\udfff")),
    expected: "accept",
  },
  {
    name: "escaped lone surrogate with uppercase hex \\uD800 (non-canonical)",
    bytes: Buffer.from(
      signRaw({ ...sampleList(), note: "\ud800" }).replace(
        "\\ud800",
        "\\uD800",
      ),
      "utf8",
    ),
    expected: "refuse",
  },
  {
    name: "lone surrogate in file name",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, name: "a\ud800b" }],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "NFC and NFD keys side by side in unknown object (signed)",
    bytes: signBytes({
      ...sampleList(),
      names: { "caf\u00e9": 1, "cafe\u0301": 2 },
    }),
    expected: "accept",
  },
  {
    name: "NFC non-ASCII file name",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, name: "caf\u00e9.tar" }],
        },
      },
    }),
    expected: "refuse",
  },
  {
    name: "NFD non-ASCII file name",
    bytes: signBytes({
      ...sampleList(),
      parts: {
        ...sampleList().parts,
        dispatcher: {
          ...sampleList().parts.dispatcher,
          files: [{ ...baseFile, name: "cafe\u0301.tar" }],
        },
      },
    }),
    expected: "refuse",
  },
];
