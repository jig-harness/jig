import { expect, test } from "bun:test";
import { disagreements, inlineIn } from "./check-policy.ts";

test("finds the scripts written into a page, by the hash a browser takes", async () => {
  // The example of the CSP specification's own text.
  const page = `<script>alert('Hello, world.');</script>
    <script src="/a.js"></script>
    <script type="application/json">{"a":1}</script>`;
  expect((await inlineIn(page)).hashes).toEqual([
    "sha256-qznLcsROx4GACP2dm0UCKCzCG+HiZ1guq6ZZDob/Tng=",
  ]);
});

test("finds a handler in an attribute, and none in text or a comment", async () => {
  expect(
    (await inlineIn(`<button onclick="go()">Go</button>`)).handlers,
  ).toEqual(["<button onclick>"]);
  expect(
    (await inlineIn(`<!-- <a onclick="x"> --><p>onclick="x"</p>`)).handlers,
  ).toEqual([]);
});

test("finds what a page loads from another site", async () => {
  const page = `<script src="/a.js"></script><img src="b.webp">
    <script src="https://example.com/a.js"></script>
    <link rel="stylesheet" href="//example.com/a.css">
    <link rel="canonical" href="https://example.com/">`;
  expect((await inlineIn(page)).foreign).toEqual([
    "<script> https://example.com/a.js",
    "<link> //example.com/a.css",
  ]);
});

test("reports each way a page and its policy can disagree", () => {
  const page = {
    file: "a.html",
    hashes: ["sha256-a"],
    handlers: [],
    foreign: [],
  };
  const all = (listed: string[]) => () => listed;
  const compare = (listed: string[]) =>
    disagreements([page], listed, all(listed));
  expect(compare(["sha256-a"])).toEqual([]);
  expect(compare(["sha256-b"])).toEqual([
    "the policy does not name a script of a.html (1 pages): sha256-a",
    "no page has the script sha256-b",
  ]);
  // A frame whose own policy names no script, whatever the pages' does.
  expect(disagreements([page], ["sha256-a"], () => [])).toEqual([
    "a.html has a script its own policy blocks: sha256-a",
  ]);
  const bad = { ...page, handlers: ["<a onclick>"], foreign: ["<img> //b"] };
  expect(disagreements([bad], ["sha256-a"], all(["sha256-a"]))).toEqual([
    "a.html has a handler the policy blocks: <a onclick>",
    "a.html loads what the policy blocks: <img> //b",
  ]);
});
