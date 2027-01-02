import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { INSTALL_COMMAND, installPaths, keysFrom } from "./first-install.ts";

const key = (kind: "ed25519" | "x25519" = "ed25519"): string =>
  (kind === "ed25519"
    ? generateKeyPairSync("ed25519")
    : generateKeyPairSync("x25519")
  ).publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64");

test("the page is built only when the switch is on", () => {
  expect(installPaths(false)).toEqual([]);
  expect(installPaths(true)).toEqual([{ params: { command: "install" } }]);
  expect(INSTALL_COMMAND).toStartWith("curl -fsSL https://");
});

test("the page is built only with two keys that jig itself would trust", () => {
  const [main, spare] = [key(), key()];
  expect(keysFrom(JSON.stringify({ main, spare }))).toEqual({ main, spare });
  for (const keys of [
    { main: "NOT-PUBLISHED-YET", spare },
    { main, spare: "NOT-PUBLISHED-YET" },
    { main, spare: main },
    // As long as a key and written like one, and no Ed25519 key.
    { main: `${"A".repeat(59)}=`, spare },
    { main, spare: key("x25519") },
    { main },
  ])
    expect(() => keysFrom(JSON.stringify(keys))).toThrow("both public keys");
});
