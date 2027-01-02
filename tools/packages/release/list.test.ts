// The signed release list as both of its readers see it: the harness's and the
// plugin launcher's. Each case goes to both, and they must agree.
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import {
  isBeforeReleases,
  manifestText,
  readManifest,
  type ReleaseManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import {
  isBeforeReleases as isBeforeReleasesAtLaunch,
  readKey,
  readList,
} from "../../../plugin/runtime/standalone-harness-list.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import { signedManifest } from "../harness/release.ts";
import { folderPart, PART, sampleList, withHub } from "./list-fixture.ts";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const keyText = publicKey
  .export({ format: "der", type: "spki" })
  .toString("base64");

/** What each reader makes of the same text: its list, or why it is refused. */
function readings(text: string) {
  const key = trustedKey(keyText);
  const launcherKey = readKey(keyText);
  if (!key.ok || !launcherKey.ok) throw new Error("the key cannot be read");
  const harness = readManifest(Buffer.from(text), key.value);
  const launcher = readList("the list", text, launcherKey.value);
  return {
    harness: harness.ok ? harness.value : harness.reason,
    launcher: launcher.ok ? launcher.value : launcher.failure.reason,
  };
}

/** Any change to a list, one its type does not allow included. */
type Edit = (list: ReleaseManifest) => unknown;
const signed = (edit: Edit = (list) => list, key: KeyObject = privateKey) =>
  signedManifest(edit(sampleList()) as ReleaseManifest, key);

const parts =
  (change: object): Edit =>
  (list) => ({ ...list, parts: { ...list.parts, ...change } });
/** The list with fields of one part changed. */
const part =
  (name: "plugin" | "jig" | "dispatcher", change: object): Edit =>
  (list) =>
    parts({ [name]: { ...list.parts[name], ...change } })(list);
/** The list of a release with a hub, changed. */
const hub =
  (change: (list: ReleaseManifest) => unknown): Edit =>
  (list) =>
    change(withHub(list));
const without = (value: object, ...names: string[]): object =>
  Object.fromEntries(
    Object.entries(value).filter(([name]) => !names.includes(name)),
  );
const file = sampleList().parts.dispatcher.files[0];
const program = sampleList().parts.jig.files[0];

describe("a release list is believed", () => {
  test.each<[string, Edit]>([
    ["without the hub's parts", (list) => list],
    ["with all of a hub", (list) => withHub(list)],
    [
      "with an operation that this harness does not have, as a later release's may",
      (list) => ({ ...list, operations: [...list.operations, "next.duty"] }),
    ],
    [
      "of another protocol version, which only running it asks about",
      (list) => ({ ...list, protocolVersion: 2 }),
    ],
    [
      "with a tool that neither reader knows",
      part("plugin", { tools: ["claude-code", "next-tool"] }),
    ],
    [
      "with a second platform",
      part("jig", {
        files: [
          program,
          { ...program, name: "jig-darwin-arm64", platform: "darwin-arm64" },
        ],
      }),
    ],
    [
      "with the addresses of its files",
      part("dispatcher", {
        files: [{ ...file, url: "https://files.example/jig-dispatcher.tar" }],
      }),
    ],
    [
      "with a part that is older than the release",
      part("jig", { firstReleased: "2026-12-31", version: "0.499.9" }),
    ],
    [
      "from a checkout, whose version names the commit",
      part("jig", { version: `0.0.0-dev.g${PART.commit}.changed` }),
    ],
    [
      "with the newest release that asked its users to act",
      (list) => ({
        ...list,
        products: {
          ...list.products,
          harness: { version: PART.version, actionRelease: 3 },
        },
      }),
    ],
  ])("%s", (_name, edit) => {
    const list = edit(sampleList());
    expect(readings(signed(edit))).toEqual({
      harness: list,
      launcher: list,
    } as never);
  });

  test.each<[string, Edit]>([
    [
      "the list itself",
      (list) => ({ ...list, next: { of: ["a later release"], n: 7 } }),
    ],
    [
      "a product",
      (list) => ({
        ...list,
        products: { ...list.products, next: { version: "1.0.0" } },
      }),
    ],
    ["the parts", parts({ next: { anything: true } })],
    ["a part", part("jig", { next: "x" })],
    ["a file", part("dispatcher", { files: [{ ...file, next: null }] })],
  ])(
    "with a field that nobody knows yet in %s, when it was signed with the rest",
    (_name, edit) => {
      const { harness, launcher } = readings(signed(edit));
      expect(harness).toMatchObject({ sequence: 3 });
      expect(launcher).toMatchObject({ sequence: 3 });
    },
  );

  test("with a hub that the absence of all its parts says is not there", () => {
    const { harness } = readings(signed());
    expect(harness).not.toHaveProperty("hub");
    expect(readings(signed(withHub)).harness).toMatchObject({
      hub: { databaseForm: 14, oldestRelease: 2 },
    });
  });
});

describe("a release list is refused", () => {
  const agree = (text: string, reason: RegExp) => {
    const { harness, launcher } = readings(text);
    expect(harness).toMatch(reason);
    expect(launcher).toMatch(reason);
  };
  const CHANGED = /signature is wrong|signature that does not verify/;
  const FORM = /is not valid at|is not in the form/;
  const ONE_TEXT = /not written in its one form/;

  test.each(["plugin", "jig", "dispatcher"] as const)(
    "with the digest of the %s changed",
    (name) => {
      const text = signed();
      const digest = sampleList().parts[name].files[0]?.digest ?? "";
      const changed = text.replace(digest, digestOf("another file"));
      expect(changed).not.toBe(text);
      agree(changed, CHANGED);
    },
  );

  test.each<[string, (text: string) => string, RegExp]>([
    [
      "with a higher number",
      (text) => text.replace('"sequence":3', '"sequence":9'),
      CHANGED,
    ],
    [
      "with a field added to the list after signing",
      (text) =>
        text.replace('"sequence":3', '"sequence":3,"zzz":1').replace(
          // In its sorted place, so that only the signature can tell.
          '"sequence":3,"zzz":1',
          '"sequence":3,"sequencf":1',
        ),
      CHANGED,
    ],
    [
      "with a field beside the list, where no signature covers it",
      (text) => text.replace('"schema":', '"note":1,"schema":'),
      FORM,
    ],
    [
      "with a field inside the signature",
      (text) => text.replace('"keyId":', '"kex":1,"keyId":'),
      FORM,
    ],
    ["with spaces", (text) => text.replaceAll('":', '": '), ONE_TEXT],
    ["without its last newline", (text) => text.trimEnd(), ONE_TEXT],
    ["with one newline more", (text) => `${text}\n`, ONE_TEXT],
    [
      "with a name given twice",
      (text) => text.replace('"sequence":3', '"sequence":9,"sequence":3'),
      ONE_TEXT,
    ],
    [
      "with a number spelled in another way",
      (text) => text.replace('"sequence":3', '"sequence":3.0'),
      ONE_TEXT,
    ],
    [
      "with a letter spelled in another way",
      (text) => text.replace('"dispatcher"', '"\\u0064ispatcher"'),
      ONE_TEXT,
    ],
    ["that is no JSON", () => "{", /not JSON/],
    ["behind a byte order mark", (text) => `\ufeff${text}`, /not JSON/],
  ])("%s", (_name, change, reason) => {
    const text = signed();
    expect(change(text)).not.toBe(text);
    agree(change(text), reason);
  });

  test("signed by another key, also in the trusted key's name", () => {
    const stranger = generateKeyPairSync("ed25519").privateKey;
    const text = signed(undefined, stranger);
    agree(text, /signed by another key|a key this machine does not trust/);
    const keyId = digestOf(Buffer.from(keyText, "base64"));
    agree(text.replace(/"keyId":"[^"]+"/, `"keyId":"${keyId}"`), CHANGED);
  });

  test("with a newer number of the format, however it is signed", () => {
    agree(
      signed().replace("manifest/v2", "manifest/v3"),
      /has format 3, and this (?:jig|launcher) reads format 2/,
    );
  });

  test("in the format from before the first release, which both readers can name", () => {
    const text = JSON.stringify({
      schema: "jig-release-manifest/v1",
      manifest: {},
    });
    agree(text, /has format 1/);
    for (const [given, isOld] of [
      [text, true],
      [signed(), false],
      ["{", false],
      ["null", false],
    ] as const) {
      expect(isBeforeReleases(Buffer.from(given))).toBe(isOld);
      expect(isBeforeReleasesAtLaunch(given)).toBe(isOld);
    }
  });

  test.each<[string, Edit, RegExp]>([
    ...(["plugin", "jig", "dispatcher"] as const).map(
      (name): [string, Edit, RegExp] => [
        `without the ${name}`,
        (list) => ({ ...list, parts: without(list.parts, name) }),
        FORM,
      ],
    ),
    ...(["plugin", "harness"] as const).map((name): [string, Edit, RegExp] => [
      `without the version of the ${name}`,
      (list) => ({ ...list, products: without(list.products, name) }),
      FORM,
    ]),
    ...["version", "commit", "bun", "firstReleased", "files"].map(
      (name): [string, Edit, RegExp] => [
        `with a jig that does not say its ${name}`,
        (list) => parts({ jig: without(list.parts.jig, name) })(list),
        FORM,
      ],
    ),
    ["numbered zero", (list) => ({ ...list, sequence: 0 }), FORM],
    [
      "numbered past what is exact",
      (list) => ({ ...list, sequence: 2 ** 53 }),
      /not whole|not in the form/,
    ],
    [
      "with a broken number in a field that nobody knows",
      (list) => ({ ...list, next: 0.5 }),
      /not whole|not in the form/,
    ],
    [
      "that nests too deep",
      (list) => ({
        ...list,
        next: Array.from({ length: 40 }).reduce((inner) => [inner], 1),
      }),
      /nests too deep|not in the form/,
    ],
    [
      "of a day that no calendar has",
      (list) => ({ ...list, date: "2027-02-30" }),
      /not valid at|is no day/,
    ],
    [
      "of a month that no calendar has",
      (list) => ({ ...list, date: "2027-13-01" }),
      /not valid at|is no day/,
    ],
    [
      "of month nought",
      (list) => ({ ...list, date: "2027-00-10" }),
      /not valid at|is no day/,
    ],
    [
      "of day nought",
      (list) => ({ ...list, date: "2027-01-00" }),
      /not valid at|is no day/,
    ],
    [
      "that is older than one of its parts",
      part("jig", { firstReleased: "2027-01-16" }),
      /is older than its jig/,
    ],
    ["with a commit that is none", part("jig", { commit: "main" }), FORM],
    [
      "with a Bun that does not say its revision",
      part("jig", { bun: { version: "1.5.0" } }),
      FORM,
    ],
    [
      "whose plugin needs an operation that jig lacks",
      part("plugin", { requires: ["harness.handshake", "owner.duty"] }),
      /plugin needs owner\.duty/,
    ],
    [
      "whose plugin needs a script that jig lacks",
      (list) => ({
        ...list,
        operations: list.operations.filter(
          (name) => name !== "skill.resolve-review-comments.resolve-thread",
        ),
        parts: {
          ...list.parts,
          plugin: {
            ...list.parts.plugin,
            requires: ["skill.resolve-review-comments.resolve-thread"],
          },
        },
      }),
      /plugin needs skill\.resolve-review-comments\.resolve-thread/,
    ],
    [
      "with an operation twice",
      (list) => ({
        ...list,
        operations: ["harness.handshake", "harness.handshake"],
      }),
      /twice|not in the form/,
    ],
    [
      "with a tool twice",
      part("plugin", { tools: ["codex", "codex"] }),
      /twice|not in the form/,
    ],
    [
      "with more programs than a list holds",
      part("jig", {
        files: Array.from({ length: 65 }, (_, at) => ({
          ...sampleList().parts.jig.files[0],
          name: `jig-${at}`,
          platform: `linux-x64-${at}`,
        })),
      }),
      FORM,
    ],
    [
      "with more tools than a list holds",
      part("plugin", {
        tools: Array.from({ length: 65 }, (_, at) => `tool-${at}`),
      }),
      FORM,
    ],
    [
      "with two programs for one platform",
      part("jig", { files: [program, { ...program, name: "jig-other" }] }),
      /names a platform twice|files of the jig once each/,
    ],
    [
      "with a program for no platform",
      part("jig", { files: [without(program ?? {}, "platform")] }),
      /without its platform|files of the jig once each/,
    ],
    [
      "with two archives of one part",
      part("dispatcher", { files: [file, { ...file, name: "other.tar" }] }),
      /one archive of the dispatcher|files of the dispatcher once each/,
    ],
    [
      "with a file name used twice",
      part("dispatcher", { files: [{ ...file, name: "jig-plugin.tar" }] }),
      /names a file twice/,
    ],
    ...["../jig", "a/b", ".hidden", "manifest.json", "A.tar", ""].map(
      (name): [string, Edit, RegExp] => [
        `with a file named ${JSON.stringify(name)}`,
        part("dispatcher", { files: [{ ...file, name }] }),
        FORM,
      ],
    ),
    ...[
      "http://files.example/x",
      "file:///etc/passwd",
      "https://user:secret@files.example/x",
      "https://user@files.example/x",
      "https://:secret@files.example/x",
      "http://127.0.0.1:8080/x",
      "https://files.example/x#part",
      "https://files.example",
      "not an address",
    ].map((url): [string, Edit, RegExp] => [
      `with a file at ${url}`,
      part("dispatcher", { files: [{ ...file, url }] }),
      /is not valid at|is not in the form|no file is fetched from/,
    ]),
    [
      "with an action of a release that is not out yet",
      (list) => ({
        ...list,
        products: {
          ...list.products,
          plugin: { version: PART.version, actionRelease: 4 },
        },
      }),
      /an action of a release that is newer/,
    ],
    ...(["databaseForm", "oldestRelease"] as const).map(
      (name): [string, Edit, RegExp] => [
        `with a hub's parts and no ${name}`,
        hub((list) => ({ ...list, hub: without(list.hub ?? {}, name) })),
        FORM,
      ],
    ),
    [
      "with a hub's parts and nothing of its database",
      hub((list) => without(list, "hub")),
      /names a hub without/,
    ],
    ...(["hub", "dashboard", "front", "integration"] as const).map(
      (name): [string, Edit, RegExp] => [
        `with a hub that lacks its part ${name}`,
        hub((list) => ({ ...list, parts: without(list.parts, name) })),
        /names a hub without/,
      ],
    ),
    [
      "with a hub that has no version",
      hub((list) => ({ ...list, products: without(list.products, "hub") })),
      /names a hub without/,
    ],
    [
      "with one part of a hub and no more",
      parts({ hub: folderPart("hub") }),
      /names a hub without/,
    ],
    [
      "with the database form and no hub",
      (list) => ({ ...list, hub: { databaseForm: 14, oldestRelease: 2 } }),
      /names a hub without/,
    ],
    [
      "with an oldest hub release that is newer than itself",
      hub((list) => ({ ...list, hub: { databaseForm: 14, oldestRelease: 4 } })),
      /oldest hub release that is newer/,
    ],
  ])("%s, although the trusted key signed it", (_name, edit, reason) => {
    agree(signed(edit), reason);
  });

  test("with a signature in another spelling of the same bytes", () => {
    const text = signed();
    const value = /"value":"([^"]+)"/.exec(text)?.[1] ?? "";
    // The last letter before the padding holds four bits that nothing reads.
    const letter = value.at(-3) ?? "";
    const other = String.fromCharCode(letter.charCodeAt(0) + 1);
    agree(text.replace(value, `${value.slice(0, -3)}${other}==`), CHANGED);
  });
});

test("the same content has one text, in whatever order it was put together", () => {
  const list = sampleList();
  const turned = Object.fromEntries(Object.entries(list).reverse());
  const signature = { keyId: digestOf("k"), value: "v" };
  expect(manifestText(turned, signature)).toBe(manifestText(list, signature));
});

test("both readers take the trusted key in its one written form only", () => {
  const padded = Buffer.concat([
    Buffer.from(keyText, "base64"),
    Buffer.from("x"),
  ]).toString("base64");
  const read = (text: string) => [trustedKey(text).ok, readKey(text).ok];
  expect(read(keyText)).toEqual([true, true]);
  expect(read(`${keyText}\n`)).toEqual([true, true]);
  for (const text of [
    padded,
    `${keyText}\n\n`,
    ` ${keyText}`,
    `${keyText}\r\n`,
    keyText.replace(/=+$/, ""),
    "",
  ])
    expect(read(text)).toEqual([false, false]);
});
