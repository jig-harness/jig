import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { digestOf } from "../../../packages/harness/src/digest.ts";
import {
  readManifest,
  type ReleasedFile,
  type ReleaseManifest,
  trustedKey,
} from "../../../packages/harness/src/manifest.ts";
import {
  readKey,
  readList,
  type ReleaseList,
} from "../../../plugin/runtime/standalone-harness-list.ts";
import { signedManifest } from "../harness/release.ts";
import { sampleList, withHub } from "./list-fixture.ts";

export const { privateKey, publicKey } = generateKeyPairSync("ed25519");
export const keyDer = publicKey.export({ format: "der", type: "spki" });
export const keyText = keyDer.toString("base64");
export const keyPem = publicKey
  .export({ format: "pem", type: "spki" })
  .toString();
export const keyId = digestOf(keyDer);

export const otherPair = generateKeyPairSync("ed25519");
export const otherKeyDer = otherPair.publicKey.export({
  format: "der",
  type: "spki",
});
export const otherKeyId = digestOf(otherKeyDer);

export const harnessKeyOutcome = trustedKey(keyText);
export const launcherKeyOutcome = readKey(keyText);
if (!harnessKeyOutcome.ok || !launcherKeyOutcome.ok) {
  throw new Defect("failed to load generated test key");
}
export const harnessKey = harnessKeyOutcome.value;
export const launcherKey = launcherKeyOutcome.value;

/**
 * Feeds exact bytes to both readers.
 * `packages/harness/src/manifest.ts` takes `Uint8Array` directly; the launcher's
 * `standalone-harness-files.ts` (`trustedText`) decodes UTF-8 fatally with
 * `ignoreBOM: true` before handing the text to `standalone-harness-list.ts` (`readList`).
 */
export function readBoth(bytes: Uint8Array) {
  const harness = readManifest(bytes, harnessKey);
  let text: string | null = null;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    text = null;
  }
  const launcher =
    text === null
      ? ({ ok: false, failure: { reason: "not UTF-8" } } as const)
      : readList("the list", text, launcherKey);
  return { harness, launcher };
}

/** Projects every known field that both readers use, stripping unknown fields. */
export function usedFile(file: ReleasedFile) {
  return {
    name: file.name,
    digest: file.digest,
    size: file.size,
    ...(file.platform === undefined ? {} : { platform: file.platform }),
    ...(file.url === undefined ? {} : { url: file.url }),
  };
}

export function usedPart(part: ReleaseManifest["parts"]["jig"]) {
  return {
    version: part.version,
    commit: part.commit,
    bun: { version: part.bun.version, revision: part.bun.revision },
    firstReleased: part.firstReleased,
    files: part.files.map(usedFile),
  };
}

export function usedFolderPart(part: ReleaseManifest["parts"]["dispatcher"]) {
  return {
    ...usedPart(part),
    tree: part.tree,
  };
}

export function usedProduct(product: ReleaseManifest["products"]["plugin"]) {
  return {
    version: product.version,
    ...(product.actionRelease === undefined
      ? {}
      : { actionRelease: product.actionRelease }),
  };
}

export function usedValues(m: ReleaseManifest | ReleaseList) {
  return {
    sequence: m.sequence,
    date: m.date,
    protocolVersion: m.protocolVersion,
    operations: [...m.operations],
    products: {
      plugin: usedProduct(m.products.plugin),
      harness: usedProduct(m.products.harness),
      ...(m.products.hub === undefined
        ? {}
        : { hub: usedProduct(m.products.hub) }),
    },
    parts: {
      plugin: {
        ...usedFolderPart(m.parts.plugin),
        tools: [...m.parts.plugin.tools],
        requires: [...m.parts.plugin.requires],
      },
      jig: usedPart(m.parts.jig),
      dispatcher: usedFolderPart(m.parts.dispatcher),
      ...(m.parts.hub === undefined
        ? {}
        : { hub: usedFolderPart(m.parts.hub) }),
      ...(m.parts.dashboard === undefined
        ? {}
        : { dashboard: usedFolderPart(m.parts.dashboard) }),
      ...(m.parts.front === undefined
        ? {}
        : { front: usedFolderPart(m.parts.front) }),
      ...(m.parts.integration === undefined
        ? {}
        : { integration: usedFolderPart(m.parts.integration) }),
    },
    ...(m.hub === undefined
      ? {}
      : {
          hub: {
            databaseForm: m.hub.databaseForm,
            oldestRelease: m.hub.oldestRelease,
          },
        }),
  };
}

/** Sets an own enumerable property without triggering Object.prototype.__proto__ setter. */
export function withOwnKey<T extends object>(
  obj: T,
  key: string,
  value: unknown,
): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(copy, k, {
      value: v,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(copy, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return copy;
}

export const omit = (obj: object, ...keys: string[]): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(obj).filter(([key]) => !keys.includes(key)),
  );

export const signRaw = (
  manifestObj: unknown,
  key: KeyObject = privateKey,
): string => signedManifest(manifestObj as ReleaseManifest, key);

export const signBytes = (
  manifestObj: unknown,
  key: KeyObject = privateKey,
): Buffer => Buffer.from(signRaw(manifestObj, key), "utf8");

export function must<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Defect(`missing ${label}`);
  return value;
}

export const validText = signRaw(sampleList());
export const validHubText = signRaw(withHub(sampleList()));
export const baseFile = must(
  sampleList().parts.dispatcher.files[0],
  "baseFile",
);
export const baseProgram = must(sampleList().parts.jig.files[0], "baseProgram");

/** Builds a nested unknown structure of exact container depth. */
export function nested(depth: number, leaf: unknown = 1): unknown {
  let cur: unknown = leaf;
  for (let i = 0; i < depth; i += 1) cur = { n: cur };
  return cur;
}

export type ExpectedVerdict = "accept" | "refuse";

export interface PlainCase {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly expected: ExpectedVerdict;
}
