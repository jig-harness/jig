import { expect, test } from "bun:test";
import { CREDENTIALS_KEY } from "../credential-vault.ts";
import { credentialFor, parseOwners } from "../credentials.ts";
import { transportFault } from "../device.ts";
import { hello } from "./fixtures.ts";
import {
  newCredential,
  REPO,
  TOKEN,
  vaultFixture,
} from "./personal-fixtures.ts";

const MINUTE = 60_000;
const viewer = { instanceId: "hub", principalId: "viewer" };

test("a phone keeps a token encrypted by default and only memory holds it open", async () => {
  const { vault, storage, unlock, github } = vaultFixture();
  vault.bind(hello);
  expect(vault.state).toMatchObject({ status: "empty", unlock: true });
  expect(await vault.add(newCredential)).toBe(true);
  expect(unlock.prompts).toBe(1);
  expect(vault.accountFor(REPO)?.login).toBe("Person");
  expect(storage.text).toContain("sealed");
  expect(storage.text).not.toContain(TOKEN);
  expect(JSON.stringify(vault.state)).not.toContain(TOKEN);

  const held = vault.accountFor(REPO);
  vault.close();
  const requests = github.calls.length;
  await expect(held?.door.account()).rejects.toThrow();
  expect(github.calls).toHaveLength(requests);
  expect(vault.state.status).toBe("locked");
  expect(vault.accountFor(REPO)).toBeUndefined();
  await vault.unlock();
  expect(vault.accountFor(REPO)?.dispatchTo).toBe("factory");
});

test("a failed device trial stores nothing and never falls back to plain storage", async () => {
  const { vault, storage, unlock } = vaultFixture();
  vault.bind(hello);
  unlock.fails = true;
  expect(await vault.add(newCredential)).toBe(false);
  expect(storage.entries.size).toBe(0);
  expect(vault.state.status).toBe("empty");
});

test("a browser that blocks storage is found out before the device asks", async () => {
  const blocked = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  const { vault, unlock, github } = vaultFixture({ storage: blocked });
  vault.bind(hello);
  expect(await vault.add(newCredential)).toBe(false);
  expect(vault.state.problem).toContain("allows storage");
  expect([unlock.prompts, github.calls.length]).toEqual([0, 0]);
});

test("an unlock expires on whichever clock ran longer and is never extended", async () => {
  const { vault, time } = vaultFixture();
  vault.bind(hello);
  await vault.add(newCredential);
  time.wall += 20 * MINUTE;
  expect(vault.setMinutes(240)).toBe(true);
  await vault.add({ ...newCredential, owners: "example" });
  expect(vault.state.status).toBe("open");
  time.elapsed += 29 * MINUTE;
  expect(vault.state.status).toBe("open");
  time.wall += 10 * MINUTE;
  expect(vault.state).toMatchObject({
    status: "locked",
    problem: "Unlock expired.",
  });
  await vault.unlock();
  // The wall clock can be set back or stand still; elapsed time still counts.
  time.elapsed += 240 * MINUTE;
  expect(vault.state.status).toBe("locked");
  await vault.unlock();
  time.wall -= 1;
  expect(vault.state.status).toBe("locked");
  expect(vault.setMinutes(241)).toBe(false);
  expect(vault.state.minutes).toBe(240);
});

test("a desktop keeps plain storage until the person turns unlock on", async () => {
  const { vault, storage } = vaultFixture({ phone: () => false });
  vault.bind(hello);
  await vault.add({ ...newCredential, cannotMerge: false });
  expect(storage.text).toContain(TOKEN);
  await vault.setUnlock(true);
  expect(storage.text).not.toContain(TOKEN);
  vault.lock();
  await vault.setUnlock(false);
  expect(vault.state.problem).toContain("Unlock your credentials first");
  expect(storage.text).not.toContain(TOKEN);
});

test("the page reports the protection a token has, not the one it would get", async () => {
  let phone = false;
  const plain = vaultFixture({ phone: () => phone });
  plain.vault.bind(hello);
  await plain.vault.add(newCredential);
  phone = true;
  expect(plain.storage.text).toContain(TOKEN);
  expect(plain.vault.state).toMatchObject({ status: "open", unlock: false });

  const sealed = vaultFixture({ phone: () => phone });
  sealed.vault.bind(hello);
  await sealed.vault.add(newCredential);
  phone = false;
  expect(sealed.vault.state).toMatchObject({ status: "open", unlock: true });
  expect(sealed.vault.setMinutes(5)).toBe(true);
  sealed.vault.forget();
  expect(sealed.vault.state.unlock).toBe(true);
});

test("a protection choice that cannot be read counts as encryption", async () => {
  const { vault, storage } = vaultFixture({ phone: () => false });
  storage.setItem("jig-relay-unlock", "{");
  vault.bind(hello);
  expect(vault.state.unlock).toBe(true);
  await vault.add(newCredential);
  expect(storage.text).not.toContain(TOKEN);
});

test("another person, Hub or tab closes what this page held open", async () => {
  const { vault, storage } = vaultFixture();
  vault.bind(hello);
  await vault.add(newCredential);
  vault.bind({ ...viewer, principalId: "someone-else" });
  expect(vault.state.status).toBe("other-viewer");
  await vault.unlock();
  expect(vault.accountFor(REPO)).toBeUndefined();
  vault.bind(viewer);
  await vault.unlock();
  expect(vault.state.status).toBe("open");
  storage.removeItem(CREDENTIALS_KEY);
  vault.storageChanged(CREDENTIALS_KEY);
  expect(vault.state.status).toBe("empty");
});

test("a moved ciphertext does not open under another person", async () => {
  const { vault, storage } = vaultFixture();
  vault.bind(hello);
  await vault.add(newCredential);
  vault.lock();
  const kept = JSON.parse(storage.getItem(CREDENTIALS_KEY) ?? "");
  storage.setItem(
    CREDENTIALS_KEY,
    JSON.stringify({ ...kept, principalId: "someone-else" }),
  );
  vault.bind({ ...viewer, principalId: "someone-else" });
  expect(vault.state.status).toBe("locked");
  await vault.unlock();
  expect(vault.state.status).toBe("locked");
  expect(vault.state.problem).toContain("could not be decrypted");
});

test("an unsafe token or page is refused before GitHub sees the token", async () => {
  const phone = vaultFixture();
  phone.vault.bind(hello);
  expect(await phone.vault.add({ ...newCredential, cannotMerge: false })).toBe(
    false,
  );
  expect(
    await phone.vault.add({ ...newCredential, token: `ghp_${"a".repeat(36)}` }),
  ).toBe(false);
  const plain = vaultFixture({
    address: () => ({ protocol: "http:", hostname: "relay.example" }),
  });
  plain.vault.bind(hello);
  expect(await plain.vault.add(newCredential)).toBe(false);
  expect([...phone.github.calls, ...plain.github.calls]).toEqual([]);
});

test("only HTTPS or a desktop's own loopback may carry a credential", () => {
  const at = (protocol: string, hostname: string, phone = false) =>
    transportFault({ protocol, hostname }, phone) === undefined;
  expect(at("https:", "relay.example", true)).toBe(true);
  expect(at("http:", "127.0.0.1")).toBe(true);
  expect(at("http:", "[::1]")).toBe(true);
  expect(at("http:", "127.0.0.1", true)).toBe(false);
  expect(at("http:", "127.0.0.1.example")).toBe(false);
  expect(at("http:", "relay.example")).toBe(false);
});

test("the owner decides which token answers", async () => {
  const accounts = [
    { login: "open", owners: [] },
    { login: "named", owners: ["example"] },
  ];
  expect(credentialFor(accounts, "Example/app")?.login).toBe("named");
  expect(credentialFor(accounts, "other/app")?.login).toBe("open");
  expect(credentialFor(accounts.slice(1), "other/app")).toBeUndefined();
  expect(parseOwners("Example/*, other")).toEqual(["example", "other"]);
  expect(parseOwners("not a/name")).toBeUndefined();

  const { vault, github } = vaultFixture();
  vault.bind(hello);
  await vault.add(newCredential);
  github.user = { id: 42, login: "Second" };
  expect(await vault.add(newCredential)).toBe(false);
  expect(vault.state.problem).toContain("every other owner");
});

test("removing one token never deletes another, even while locked", async () => {
  const { vault, storage, github } = vaultFixture();
  vault.bind(hello);
  await vault.add({ ...newCredential, owners: "example" });
  github.user = { id: 42, login: "Second" };
  expect(await vault.add(newCredential)).toBe(true);
  vault.lock();
  await vault.remove("Second");
  expect(storage.getItem(CREDENTIALS_KEY)).not.toBeNull();
  await vault.unlock();
  await vault.remove("second");
  expect(vault.state.accounts.map(({ login }) => login)).toEqual(["Person"]);
  await vault.remove("Person");
  expect(vault.state.status).toBe("empty");
});
