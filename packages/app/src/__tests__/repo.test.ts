import { expect, test } from "bun:test";
import { repoIcon, repoName } from "../repo.ts";
import { useDocument } from "./dom.ts";

useDocument();

const SVG_URI = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64")}`;
const SCRIPT_SVG_URI = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8").toString("base64")}`;
const EXTERNAL_SVG_URI = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>', "utf8").toString("base64")}`;
const TRUNCATED_PNG_URI = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]).toString("base64")}`;

test("every repository without a known icon shows one neutral mark, no colour of its own", () => {
  const mark = (name: string, icons?: Map<string, string>) =>
    repoIcon(name, icons).outerHTML;
  const names = ["example/app", "example/part-1", "other/tool"];
  expect(new Set(names.map((name) => mark(name))).size).toBe(1);
  expect(mark("example/app", new Map([["example/other", SVG_URI]]))).toBe(
    mark("other/tool"),
  );
  const shown = repoIcon("example/app");
  expect([shown.getAttribute("width"), shown.getAttribute("height")]).toEqual([
    "16",
    "16",
  ]);
  for (const node of shown.querySelectorAll("*"))
    expect(["none", null]).toContain(node.getAttribute("fill"));
});

test("a list leaves the owner to a screen reader and to hovering", () => {
  const brief = repoName("example/app", true);
  expect(brief.querySelector(".sr-only")?.textContent).toBe("example/");
  expect([brief.textContent, brief.title]).toEqual([
    "example/app",
    "example/app",
  ]);
  expect(repoName("example/app").querySelector(".sr-only")).toBeNull();
});

test("a repository with a validated icon renders an image, and unsafe URIs fall back to the neutral mark", () => {
  const icons = new Map([
    ["example/app", SVG_URI],
    ["example/unsafe", "https://example.com/icon.svg"],
  ]);
  const img = repoIcon("Example/App", icons);
  expect(img.tagName.toLowerCase()).toBe("img");
  expect(img.getAttribute("src")).toBe(SVG_URI);
  expect(img.getAttribute("alt")).toBe("");
  expect(img.getAttribute("aria-hidden")).toBe("true");

  const named = repoName("example/app", true, icons);
  expect(named.querySelector("img.repo-icon")?.getAttribute("src")).toBe(
    SVG_URI,
  );

  const fallback = repoIcon("example/unsafe", icons);
  expect(fallback.tagName.toLowerCase()).toBe("svg");
  expect(repoIcon("example/other", icons).tagName.toLowerCase()).toBe("svg");
});

test("app re-validates icon data URIs for scripts, external addresses, truncated PNGs, and falls back on image error", () => {
  const icons = new Map([
    ["example/script", SCRIPT_SVG_URI],
    ["example/external", EXTERNAL_SVG_URI],
    ["example/truncated", TRUNCATED_PNG_URI],
    ["example/valid", SVG_URI],
  ]);
  expect(repoIcon("example/script", icons).tagName.toLowerCase()).toBe("svg");
  expect(repoIcon("example/external", icons).tagName.toLowerCase()).toBe("svg");
  expect(repoIcon("example/truncated", icons).tagName.toLowerCase()).toBe(
    "svg",
  );

  // If a decoded <img> still fails to load in the browser, the neutral mark takes its place.
  const host = document.createElement("div");
  const img = repoIcon("example/valid", icons);
  host.append(img);
  expect(host.querySelector("img.repo-icon")).not.toBeNull();
  img.dispatchEvent(new Event("error"));
  expect(host.querySelector("img.repo-icon")).toBeNull();
  expect(host.querySelector("svg.repo-icon")).not.toBeNull();
});
