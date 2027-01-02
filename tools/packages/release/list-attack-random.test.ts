// 20,000 random changes to a list, half before it is signed and half after: the
// two readers agree on each, and neither accepts one changed after signing.
import { describe, expect, test } from "bun:test";
import { canonicalJson } from "../../../packages/harness/src/digest.ts";
import { sampleList, withHub } from "./list-fixture.ts";

import {
  must,
  readBoth,
  signBytes,
  usedValues,
  validHubText,
  validText,
} from "./list-attack-readers.ts";

function makeRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FUZZ_STRINGS: readonly string[] = [
  "",
  "0",
  "0.500.0",
  "0.0.0-dev",
  `0.0.0-dev.g${"a".repeat(40)}`,
  "1000000000.0.0",
  "a".repeat(65),
  "a".repeat(129),
  "0".repeat(40),
  "0".repeat(39),
  `sha256:${"0".repeat(64)}`,
  `sha256:${"A".repeat(64)}`,
  "2027-01-15",
  "2027-01-16",
  "2027-02-29",
  "2028-02-29",
  "2027-13-01",
  "manifest.json",
  "../x",
  "a/b",
  "a\x00b",
  "linux-x64",
  "darwin-arm64",
  "linux",
  "claude-code",
  "codex",
  "harness.handshake",
  "a.b",
  "a.b.c.d.e",
  "https://a.example/x",
  "http://127.0.0.1/x",
  "http://[::1]/x",
  "http://a.example/x",
  "https://user@a.example/x",
  "https://a.example/x#f",
  `https://a.example/${"a".repeat(2029)}😀`,
  `https://a.example/${"a".repeat(2031)}`,
  "caf\u00e9",
  "cafe\u0301",
  "\ud800",
  "__proto__",
  "constructor",
];

const FUZZ_VALUES: readonly unknown[] = [
  null,
  true,
  false,
  0,
  -0,
  1,
  -1,
  2,
  3,
  4,
  0.5,
  Number.MAX_SAFE_INTEGER,
  Number.MIN_SAFE_INTEGER,
  2 ** 53,
  -(2 ** 53),
  [],
  {},
  ...FUZZ_STRINGS,
];

function mutateBeforeSign(
  root: Record<string, unknown>,
  rng: () => number,
): void {
  const pick = <T>(xs: readonly T[]): T =>
    must(xs[Math.floor(rng() * xs.length)], "pick");
  const randInt = (n: number) => Math.floor(rng() * n);

  const fields: {
    parent: Record<string, unknown> | unknown[];
    key: string | number;
  }[] = [];
  const objects: Record<string, unknown>[] = [];
  const arrays: unknown[][] = [];

  function walk(node: unknown) {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      arrays.push(node);
      for (let i = 0; i < node.length; i += 1) {
        fields.push({ parent: node, key: i });
        walk(node[i]);
      }
    } else {
      const rec = node as Record<string, unknown>;
      objects.push(rec);
      for (const k of Object.keys(rec)) {
        fields.push({ parent: rec, key: k });
        walk(rec[k]);
      }
    }
  }
  walk(root);

  const op = randInt(6);
  if (op === 0 && fields.length > 0) {
    const t = pick(fields);
    if (Array.isArray(t.parent)) t.parent[Number(t.key)] = pick(FUZZ_VALUES);
    else {
      Object.defineProperty(t.parent, String(t.key), {
        value: pick(FUZZ_VALUES),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  } else if (op === 1 && fields.length > 0) {
    const t = pick(fields);
    if (Array.isArray(t.parent)) t.parent.splice(Number(t.key), 1);
    else delete t.parent[String(t.key)];
  } else if (op === 2 && objects.length > 0) {
    const o = pick(objects);
    const k = pick([
      "extra",
      "__proto__",
      "constructor",
      "hub",
      "url",
      "platform",
      "actionRelease",
      "oldestRelease",
      "databaseForm",
      "dashboard",
      "front",
      "integration",
      "caf\u00e9",
      "cafe\u0301",
      "\ud800",
    ]);
    Object.defineProperty(o, k, {
      value: pick(FUZZ_VALUES),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } else if (op === 3 && arrays.length > 0) {
    const a = pick(arrays);
    if (a.length > 0) a.push(structuredClone(pick(a)));
  } else if (op === 4 && objects.length > 0) {
    const o = pick(objects);
    const depth = pick([28, 30, 31, 32, 34]);
    let cur: unknown = pick([1, null, {}, []]);
    for (let i = 0; i < depth; i += 1) cur = rng() < 0.5 ? [cur] : { a: cur };
    o.deep = cur;
  } else if (op === 5) {
    const parts = root.parts as
      | Record<string, { files?: unknown[] }>
      | undefined;
    const p = parts?.[pick(["plugin", "jig", "dispatcher", "hub"])];
    if (p && Array.isArray(p.files)) {
      p.files.push({
        name: pick(["extra-file", "jig-plugin.tar", "a.tar"]),
        digest: `sha256:${"1".repeat(64)}`,
        size: pick([0, 1, 10]),
        ...(rng() < 0.5
          ? { platform: pick(["darwin-arm64", "linux-x64"]) }
          : {}),
        ...(rng() < 0.5 ? { url: pick(FUZZ_STRINGS) } : {}),
      });
    }
  }
}

function mutateAfterSign(orig: Buffer, rng: () => number): Buffer {
  const randInt = (n: number) => Math.floor(rng() * n);
  const pick = <T>(xs: readonly T[]): T =>
    must(xs[Math.floor(rng() * xs.length)], "pick");
  const edits = 1 + randInt(3);
  let out = Buffer.from(orig);
  for (let e = 0; e < edits; e += 1) {
    const op = randInt(6);
    if (op === 0 && out.length > 0) {
      const pos = randInt(out.length);
      out[pos] = ((out[pos] ?? 0) + 1 + randInt(255)) & 0xff;
    } else if (op === 1 && out.length > 1) {
      const pos = randInt(out.length);
      out = Buffer.concat([out.subarray(0, pos), out.subarray(pos + 1)]);
    } else if (op === 2) {
      const pos = randInt(out.length + 1);
      out = Buffer.concat([
        out.subarray(0, pos),
        Buffer.from([randInt(256)]),
        out.subarray(pos),
      ]);
    } else if (op === 3 && out.length > 2) {
      const pos = randInt(out.length - 1);
      const a = out[pos] ?? 0;
      out[pos] = out[pos + 1] ?? 0;
      out[pos + 1] = a;
    } else if (op === 4) {
      const tok = pick([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(" "),
        Buffer.from("\n"),
        Buffer.from("\r"),
        Buffer.from([0xff]),
      ]);
      out = rng() < 0.5 ? Buffer.concat([tok, out]) : Buffer.concat([out, tok]);
    } else {
      // Targeted canonical-breaking or post-sign semantic edit
      const str = out.toString("latin1");
      const edited = pick([
        str.replace('"sequence":3', '"sequence":4'),
        str.replace('"sequence":3', '"sequence":3.0'),
        str.replace('"sequence":3', '"sequence":3,"sequencf":1'),
        str.replace('":', '": '),
      ]);
      out = Buffer.from(edited, "latin1");
    }
  }
  if (out.equals(orig)) {
    out[0] = ((out[0] ?? 0) ^ 0x01) & 0xff;
  }
  return out;
}

describe("randomized differential fuzzing (20,000+ cases)", () => {
  test("10,000 pre-signing and 10,000 post-signing random mutations agree and refuse tampering", () => {
    const seed = Number.parseInt(process.env.JIG_LIST_SEED ?? "1485053991", 10);
    console.log(`list fuzz seed=${seed}`);
    const rng = makeRng(seed);

    const preCases = 10_000;
    const postCases = 10_000;
    const preDiffs: string[] = [];
    const postAccepts: string[] = [];

    const baseNoHub = Buffer.from(validText, "utf8");
    const baseWithHub = Buffer.from(validHubText, "utf8");

    for (let i = 0; i < preCases; i += 1) {
      const base = rng() < 0.5 ? sampleList() : withHub(sampleList());
      const clone = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
      const edits = 1 + Math.floor(rng() * 3);
      for (let e = 0; e < edits; e += 1) mutateBeforeSign(clone, rng);
      const bytes = signBytes(clone);
      const { harness, launcher } = readBoth(bytes);
      if (harness.ok !== launcher.ok) {
        if (preDiffs.length < 5) {
          preDiffs.push(
            `case ${i}: H=${harness.ok ? "OK" : harness.reason} | L=${launcher.ok ? "OK" : launcher.failure.reason}`,
          );
        }
      } else if (harness.ok && launcher.ok) {
        const hv = canonicalJson(usedValues(harness.value));
        const lv = canonicalJson(usedValues(launcher.value));
        if (hv !== lv && preDiffs.length < 5) {
          preDiffs.push(`case ${i}: value mismatch`);
        }
      }
    }

    for (let i = 0; i < postCases; i += 1) {
      const orig = rng() < 0.5 ? baseNoHub : baseWithHub;
      const mutated = mutateAfterSign(orig, rng);
      const { harness, launcher } = readBoth(mutated);
      if (harness.ok || launcher.ok) {
        if (postAccepts.length < 5) {
          postAccepts.push(`case ${i}: H=${harness.ok} L=${launcher.ok}`);
        }
      }
    }

    expect(postAccepts).toEqual([]);
    expect(preDiffs).toEqual([]);
  }, 60_000);
});
