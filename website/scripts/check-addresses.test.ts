import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addressesIn, missingAddresses } from "./check-addresses.ts";

const site = () => {
  const dist = mkdtempSync(join(tmpdir(), "addresses-"));
  mkdirSync(join(dist, "adopt"));
  mkdirSync(join(dist, "bare"));
  writeFileSync(join(dist, "adopt/index.html"), '<h2 id="ways">Ways</h2>');
  writeFileSync(join(dist, "adopt/index.md"), "## Ways");
  writeFileSync(join(dist, "bare/index.html"), "<p>x</p>");
  writeFileSync(join(dist, "llms.txt"), "# T");
  return dist;
};

test("an address that answers is not reported", () => {
  expect(
    missingAddresses(["/adopt/", "/adopt/#ways", "/llms.txt"], site()),
  ).toEqual([]);
});

test("a lost page, copy, anchor or file is reported", () => {
  expect(
    missingAddresses(["/gone/", "/bare/", "/adopt/#old", "/x.json"], site()),
  ).toEqual([
    "/gone/ (no such page or file)",
    "/bare/ (its Markdown copy is gone)",
    "/adopt/#old (no such anchor)",
    "/x.json (no such page or file)",
  ]);
});

test("the list holds the site's main pages, each once", () => {
  const list = addressesIn(
    readFileSync(new URL("addresses.txt", import.meta.url), "utf8"),
  );
  expect(new Set(list).size).toBe(list.length);
  for (const page of ["/", "/adopt/", "/factory/unattended/", "/search.json"])
    expect(list).toContain(page);
  for (const address of list) expect(address).toStartWith("/");
});
