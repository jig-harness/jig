import { expect, test } from "bun:test";
import { repoIcon, repoName } from "../repo.ts";
import { useDocument } from "./dom.ts";

useDocument();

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
