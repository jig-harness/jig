import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDemo, bundle, demoPage } from "./build-demo.ts";
import { MANIFEST, stillProblems, stillsDir } from "./stills.ts";

test("the demo's page asks for nothing but its own files", async () => {
  const folder = await mkdtemp(join(tmpdir(), "jig-demo-"));
  await buildDemo(folder);
  const page = readFileSync(join(folder, "index.html"), "utf8");
  expect(page).toContain("connect-src 'none'");
  expect(page).toContain('name="robots" content="noindex"');
  expect(page).not.toMatch(/https?:|manifest|worker-src|apple-|integrity/);
  expect(page.indexOf("./frame.js")).toBeLessThan(page.indexOf("./relay.js"));
  for (const [, address] of page.matchAll(/(?:src|href)="([^"]*)"/g))
    expect(address).toMatch(/^(\.\/|#)/);
  for (const [, file] of page.matchAll(/(?:src|href)="\.\/([^"]+)"/g))
    expect(existsSync(join(folder, file ?? ""))).toBe(true);
});

test("a stylesheet that does not build stops the build", async () => {
  const folder = await mkdtemp(join(tmpdir(), "jig-demo-"));
  const styles = join(folder, "demo.css");
  writeFileSync(styles, '@import "./gone.css";');
  await expect(bundle(styles, {})).rejects.toThrow("gone.css");
});

test("a dashboard page the edits no longer fit stops the build", () => {
  expect(() => demoPage("<html></html>")).toThrow("no longer has");
});

test("the pictures are the ones taken from today's sample team", async () => {
  const record = await Bun.file(join(stillsDir, MANIFEST)).json();
  expect(stillProblems(record)).toEqual([]);
  expect(stillProblems({ ...record, sample: "" })).toHaveLength(1);
  expect(stillProblems({ ...record, stills: {} })).toHaveLength(4);
});
