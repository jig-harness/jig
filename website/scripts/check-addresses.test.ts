import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addressesIn,
  anchorsIn,
  listedAddresses,
  missingAddresses,
  notShipped,
} from "./check-addresses.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true });
});

/** A built site with one page that is whole and one of each way to be broken. */
function site(): string {
  const dist = mkdtempSync(join(tmpdir(), "addresses-"));
  made.push(dist);
  const page = (path: string, html: string, copy?: string) => {
    mkdirSync(join(dist, path));
    writeFileSync(join(dist, path, "index.html"), html);
    if (copy !== undefined) writeFileSync(join(dist, path, "index.md"), copy);
  };
  page("adopt", "<h2 id='ways'>Ways</h2>", '<a id="ways"></a>\n\n## Ways');
  page("bare", "<p>x</p>");
  page("lookalike", '<p data-id="ways">x</p><!-- id="ways" -->', "x");
  page("copyless", '<h2 id="ways">Ways</h2>', "## Ways");
  mkdirSync(join(dist, "folder.json"));
  writeFileSync(join(dist, "llms.txt"), "# T");
  return dist;
}

test("an address that answers is not reported", async () => {
  expect(
    await missingAddresses(["/adopt/", "/adopt/#ways", "/llms.txt"], site()),
  ).toEqual([]);
});

test("a lost page, copy, anchor or file is reported", async () => {
  const addresses = [
    "/gone/",
    "/bare/",
    "/lookalike/#ways",
    "/copyless/#ways",
    "/folder.json",
  ];
  expect(await missingAddresses(addresses, site())).toEqual([
    "/gone/ (no such page or file)",
    "/bare/ (its Markdown copy is gone)",
    "/lookalike/#ways (no such anchor)",
    "/copyless/#ways (no such anchor in its Markdown copy)",
    "/folder.json (no such page or file)",
  ]);
});

test("a list is read without its comments, and its anchors by page", () => {
  const list = addressesIn("# why\n\n/\n/a/#x\n/a/#y\n");
  expect(list).toEqual(["/", "/a/#x", "/a/#y"]);
  expect([...anchorsIn(list)]).toEqual([["/a/", new Set(["x", "y"])]]);
});

test("the committed list holds the site's main pages, each once", () => {
  const list = listedAddresses();
  expect(new Set(list).size).toBe(list.length);
  for (const page of ["/", "/adopt/", "/factory/unattended/", "/search.json"])
    expect(list).toContain(page);
  for (const address of list) expect(address).toStartWith("/");
});

test("an address a version never had is told from one that is gone", () => {
  const root = mkdtempSync(join(tmpdir(), "version-"));
  made.push(root);
  for (const file of [
    "skills/audit/README.md",
    "skills/audit/SKILL.md",
    "skills/adr/SKILL.md",
    "agents/review-arbiter.md",
    "protocol/data/mailbox.json",
  ]) {
    mkdirSync(join(root, "plugin", file, ".."), { recursive: true });
    writeFileSync(join(root, "plugin", file), "x");
  }
  const absent = (address: string) => notShipped(address, root);
  expect(absent("/skills/audit/skill/")).toBe(false);
  expect(absent("/skills/accept-epic/skill/")).toBe(true);
  expect(absent("/skills/adr/")).toBe(false);
  expect(absent("/skills/adr/skill/")).toBe(true);
  expect(absent("/skills/review-arbiter/")).toBe(false);
  expect(absent("/protocol/mailbox/")).toBe(false);
  expect(absent("/protocol/addresses/")).toBe(true);
  expect(absent("/skills/")).toBe(false);
  expect(absent("/adopt/plugin/")).toBe(false);
});
