import { expect, test } from "bun:test";
import { repoIcon, repoName } from "../repo.ts";
import { useDocument } from "./dom.ts";

useDocument();

const SVG_URI = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64")}`;

test("a repository keeps its sign, and others mostly have another", () => {
  const sign = (name: string) => repoIcon(name).innerHTML;
  expect(sign("example/app")).toBe(sign("Example/App"));
  const names = Array.from(
    { length: 12 },
    (_, index) => `example/part-${index}`,
  );
  expect(new Set(names.map(sign)).size).toBeGreaterThan(8);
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

test("a repository with a validated icon renders an image, and unsafe URIs fall back to the generated sign", () => {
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
