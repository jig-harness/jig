import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  formatPublicationRefusal,
  publicationRefusalCode,
  publicationRefusals,
} from "@jig/protocol/publication-preview";
import { CredentialVault } from "../credential-vault.ts";
import {
  deviceUnlock,
  toBase64Url,
  type UnlockHandle,
} from "../local-unlock.ts";
import {
  CLEAR_CACHE_MESSAGE,
  isRelayBuildCache,
  isRelayCacheName,
} from "../sw-policy.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const APP_SRC = join(REPO_ROOT, "packages/app/src");

const originals = ["navigator", "PublicKeyCredential"].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);

afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

/** Encrypts a credential payload with the exact pre-rename HKDF info string
 * (`jig-relay/credentials/v1`) and AES-GCM parameters. */
async function sealWithLegacyHkdf(
  secret: Uint8Array<ArrayBuffer>,
  plain: string,
  context: string,
): Promise<{ readonly iv: string; readonly data: string }> {
  const source = await crypto.subtle.importKey("raw", secret, "HKDF", false, [
    "deriveKey",
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(32),
      info: new TextEncoder().encode("jig-relay/credentials/v1"),
    },
    source,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = new Uint8Array(12).fill(9);
  const encrypted = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(context),
    },
    key,
    new TextEncoder().encode(plain),
  );
  return {
    iv: toBase64Url(iv),
    data: toBase64Url(new Uint8Array(encrypted)),
  };
}

describe("ADR-0037 stored state and contract compatibility", () => {
  test("installed app manifest keeps its identity, start address, and scope", () => {
    const manifest = JSON.parse(
      readFileSync(join(APP_SRC, "manifest.webmanifest"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest.id).toBe("/");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
  });

  test("browser storage, cache, lock, channel, and route constants are unchanged", () => {
    expect(isRelayCacheName("jig-relay-v1")).toBe(true);
    expect(isRelayBuildCache("jig-relay-0123456789abcdef01234567")).toBe(true);
    expect(CLEAR_CACHE_MESSAGE).toBe("JIG_SW_CLEAR_CACHE");

    const sourceExpectations: readonly (readonly [string, string])[] = [
      ["packages/app/src/credential-vault.ts", '"jig-relay-credentials"'],
      ["packages/app/src/credential-vault.ts", '"jig-relay-unlock"'],
      ["packages/app/src/credential-vault.ts", '"jig-relay-probe"'],
      ["packages/app/src/command-tokens.ts", '"jig-relay-pending-token"'],
      ["packages/app/src/device-keep.ts", '"jig-relay-keep-view"'],
      ["packages/app/src/device-keep.ts", '"jig-relay-keep-ended"'],
      ["packages/app/src/personal-write.ts", '"jig-relay-outcomes"'],
      ["packages/app/src/view-store-idb.ts", '"jig-relay-view"'],
      ["packages/app/src/push-device.ts", '"jig-relay-push"'],
      ["packages/app/src/ready-badge.ts", '"jig-relay-ready-badge"'],
      ["packages/app/src/local-unlock.ts", '"jig-relay/credentials/v1"'],
      ["packages/app/src/sw-shell.ts", '"/relay.html"'],
      ["packages/app/src/sw-shell.ts", '"/relay.js"'],
      ["packages/app/src/sw-shell.ts", '"X-Jig-Relay-Shell"'],
      ["packages/hub/src/server/relay.ts", '"/relay.html"'],
      ["packages/hub/src/server/relay.ts", '"/relay.js"'],
      ["packages/hub/src/server/relay.ts", 'startsWith("jig-relay-")'],
      ["packages/front/src/front.ts", '"/relay.html"'],
      ["packages/front/src/front.ts", '"/relay.js"'],
    ];
    for (const [rel, needle] of sourceExpectations) {
      expect(readFileSync(join(REPO_ROOT, rel), "utf8")).toContain(needle);
    }
  });

  test("existing passkey and sealed credentials still unlock, and new passkeys omit rp.id", async () => {
    let createdOptions: PublicKeyCredentialCreationOptions | undefined;
    const prfSecret = new Uint8Array(32).fill(42);
    const handle: UnlockHandle = {
      id: toBase64Url(new Uint8Array([4, 5, 6])),
      salt: toBase64Url(new Uint8Array(32).fill(7)),
    };

    Object.defineProperties(globalThis, {
      navigator: {
        configurable: true,
        value: {
          credentials: {
            async create(options: CredentialCreationOptions) {
              createdOptions = options.publicKey;
              return {
                rawId: new Uint8Array([4, 5, 6]).buffer,
                getClientExtensionResults: () => ({ prf: { enabled: true } }),
              };
            },
            async get() {
              const authData = new Uint8Array(37);
              authData[32] = 0x04;
              return {
                response: { authenticatorData: authData.buffer },
                getClientExtensionResults: () => ({
                  prf: { results: { first: prfSecret.slice().buffer } },
                }),
              };
            },
          },
        },
      },
      PublicKeyCredential: { configurable: true, value: class {} },
    });

    // 1. Existing credentials sealed under jig-relay/credentials/v1 and stored
    //    under jig-relay-credentials + jig-relay-unlock still decrypt and unlock.
    const viewer = { instanceId: "inst-1", principalId: "front:alice" };
    const context = JSON.stringify([
      1,
      viewer.instanceId,
      viewer.principalId,
      handle.id,
      handle.salt,
    ]);
    const payload = JSON.stringify([
      {
        login: "octocat",
        accountId: 1,
        token: "github_pat_existing_device_token",
        owners: [],
        dispatchTo: "",
        revision: "rev-1",
      },
    ]);
    const sealed = await sealWithLegacyHkdf(
      prfSecret.slice(),
      payload,
      context,
    );
    const storage = memoryStorage({
      "jig-relay-credentials": JSON.stringify({
        v: 1,
        kind: "sealed",
        ...viewer,
        handle,
        ...sealed,
      }),
      "jig-relay-unlock": JSON.stringify({ v: 1, enabled: true, minutes: 30 }),
    });
    const vault = new CredentialVault({
      storage,
      unlock: deviceUnlock,
      phone: () => false,
      address: () => ({ protocol: "https:", hostname: "jig.example" }),
    });
    vault.bind(viewer);
    expect(vault.state.status).toBe("locked");
    await vault.unlock();
    expect(vault.state.status).toBe("open");
    expect(vault.state.accounts[0]?.login).toBe("octocat");

    // 2. New passkey enrollment keeps rp.id undefined (effective origin domain)
    //    while presenting Jig to the user.
    const ac = new AbortController();
    await deviceUnlock.enroll(ac.signal);
    expect(createdOptions?.rp.id).toBeUndefined();
    expect(createdOptions?.rp.name).toBe("Jig");
    expect(createdOptions?.user.name).toBe("Jig on this browser");
    expect(createdOptions?.user.displayName).toBe("Jig on this browser");
  });

  test("renamed publication refusals stay wire-compatible in both directions with releases 24–27", () => {
    const cases = [
      ["hub-unadmitted", "The Hub did not admit a publication write."],
      [
        "repo-unconfigured",
        "This host's publisher settings do not name the repository.",
      ],
      [
        "round-branch-foreign",
        "The round's branch is not one that a host of Jig made.",
      ],
      [
        "git-command-failed",
        "This host's git command failed while preparing publication.",
      ],
      [
        "git-attributes-failed",
        "This host's git could not read the attributes of the files in conflict.",
      ],
      [
        "git-conflict-markers-failed",
        "This host's git could not look for conflict markers.",
      ],
      [
        "git-merge-failed",
        "This host's git could not merge the base branch itself.",
      ],
      ["record-damaged", "This host's local publication record is damaged."],
      ["record-missing", "This host's local publication record is missing."],
      [
        "linear-token-missing",
        "This host has no Linear token configured for the issue's organization.",
      ],
      [
        "linear-team-unserved",
        "This host does not serve the issue's Linear team.",
      ],
    ] as const;
    for (const [code, wire] of cases) {
      // New dispatcher emits the release 24–27 wire prefix so an older Hub classifies it.
      expect(formatPublicationRefusal(code)).toBe(wire);
      expect(formatPublicationRefusal(code, "detail")).toBe(`${wire} detail`);
      // New Hub classifies both the release 24–27 wire string (with or without detail) and the new display wording.
      expect(publicationRefusalCode(wire)).toBe(code);
      expect(publicationRefusalCode(`${wire} detail`)).toBe(code);
      expect(publicationRefusalCode(publicationRefusals[code])).toBe(code);
      // Display wording shown to dashboard users avoids "host" and "Hub".
      expect(publicationRefusals[code]).not.toMatch(/\b(host|hub)\b/i);
    }
  });
});
