import { expect, test } from "bun:test";
import {
  INSTALL_COMMAND,
  installPaths,
  IS_PUBLISHED,
  keysFrom,
} from "./first-install.ts";

const main = `${"A".repeat(59)}=`;
const spare = `${"B".repeat(59)}=`;

test("no page shows the command before the first publication", () => {
  expect(IS_PUBLISHED).toBe(false);
  expect(installPaths(IS_PUBLISHED)).toEqual([]);
  expect(installPaths(true)).toEqual([{ params: { command: "install" } }]);
  expect(INSTALL_COMMAND).toStartWith("curl -fsSL https://");
});

test("the page is not built without both keys", () => {
  expect(keysFrom(JSON.stringify({ main, spare }))).toEqual({ main, spare });
  for (const keys of [
    { main: "NOT-PUBLISHED-YET", spare },
    { main, spare: "NOT-PUBLISHED-YET" },
    { main, spare: main },
  ])
    expect(() => keysFrom(JSON.stringify(keys))).toThrow("both public keys");
});
