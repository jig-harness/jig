import { afterEach, expect, spyOn, test } from "bun:test";
import { deviceUnlock, UnlockError } from "../local-unlock.ts";

const { signal } = new AbortController();
const originals = ["navigator", "PublicKeyCredential"].map(
  (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
);
afterEach(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

/** A platform authenticator: one secret per credential, mixed with the salt. */
function device(
  behavior: {
    prf?: boolean;
    verified?: boolean;
    drifts?: boolean;
    cancels?: boolean;
  } = {},
) {
  const { prf = true, verified = true, drifts, cancels } = behavior;
  const prompts: string[] = [];
  const results: Uint8Array[] = [];
  const credentials = {
    async create() {
      prompts.push("create");
      if (cancels) throw new DOMException("", "NotAllowedError");
      return {
        rawId: new Uint8Array([1, 2, 3]).buffer,
        getClientExtensionResults: () => ({ prf: { enabled: prf } }),
      };
    },
    async get({ publicKey }: CredentialRequestOptions) {
      prompts.push("get");
      expect(publicKey?.userVerification).toBe("required");
      const salt = publicKey?.extensions?.prf?.eval?.first as Uint8Array;
      const secret = Uint8Array.from(
        salt,
        (byte) => byte ^ (drifts ? prompts.length : 7),
      );
      results.push(secret);
      const authenticatorData = new Uint8Array(37);
      authenticatorData[32] = verified ? 5 : 1;
      return {
        response: { authenticatorData: authenticatorData.buffer },
        getClientExtensionResults: () => ({
          prf: { results: { first: secret.buffer } },
        }),
      };
    },
  };
  Object.defineProperties(globalThis, {
    navigator: { configurable: true, value: { credentials } },
    PublicKeyCredential: { configurable: true, value: class {} },
  });
  return { prompts, results };
}

async function code(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => "resolved",
    (error: unknown) => (error instanceof UnlockError ? error.code : "other"),
  );
}

test("a device key is used only after two separate answers agree", async () => {
  const { prompts, results } = device();
  const imported = spyOn(crypto.subtle, "importKey");
  const { handle, key } = await deviceUnlock.enroll(signal);
  expect(prompts).toEqual(["create", "get", "get"]);
  const sealed = await key.seal("kept text", "context");
  const again = await deviceUnlock.open(handle, signal);
  expect(await again.open(sealed, "context")).toBe("kept text");
  expect(await code(again.open(sealed, "other"))).toBe("other");
  // The secret bytes the browser handed over are erased, and so is each copy.
  for (const [, copy] of imported.mock.calls)
    expect([...(copy as Uint8Array)].every((byte) => byte === 0)).toBe(true);
  expect(imported).toHaveBeenCalledTimes(3);
  imported.mockRestore();
  expect(results.every((bytes) => bytes.every((byte) => byte === 0))).toBe(
    true,
  );
});

test("a device that cannot prove its key protects nothing", async () => {
  device({ prf: false });
  expect(await code(deviceUnlock.enroll(signal))).toBe("unavailable");
  device({ drifts: true });
  expect(await code(deviceUnlock.enroll(signal))).toBe("unavailable");
  device({ verified: false });
  expect(await code(deviceUnlock.enroll(signal))).toBe("unavailable");
  device({ cancels: true });
  expect(await code(deviceUnlock.enroll(signal))).toBe("cancelled");
  Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  expect(await code(deviceUnlock.enroll(signal))).toBe("unavailable");
});
