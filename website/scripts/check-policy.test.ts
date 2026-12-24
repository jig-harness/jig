import { expect, test } from "bun:test";
import { inlineIn } from "./check-policy.ts";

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
