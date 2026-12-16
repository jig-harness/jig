/**
 * Finding identity, version 1: repository, instance, normalized scope and
 * normalized cause, so spelling differences never split one cause in two.
 */
import { describe, expect, it } from "bun:test";
import {
  canonicalJson,
  digestOf,
  findingId,
  normalizeCause,
  normalizeRepository,
  normalizeScope,
} from "./identity.ts";

describe("normalization", () => {
  it("reads one repository however it is spelled", () => {
    const spellings = [
      "Example/App",
      "example/app.git",
      "https://github.com/example/app/",
      "http://github.com/Example/App.git",
      "git@github.com:example/app.git",
      "ssh://git@github.com/example/app.git",
      "ssh://git@github.com:22/example/app.git",
      "  example/app  ",
    ];
    for (const spelling of spellings)
      expect(normalizeRepository(spelling)).toBe("example/app");
    // Another host's repository of the same name is another repository.
    expect(normalizeRepository("git@git.example.com:example/app.git")).toBe(
      "git.example.com/example/app",
    );
    expect(normalizeRepository("https://git.example.com/example/app")).toBe(
      "git.example.com/example/app",
    );
  });

  it("reads one scope however its path is spelled", () => {
    expect(normalizeScope("./services//example/")).toBe("services/example");
    expect(normalizeScope("services\\example")).toBe("services/example");
    expect(normalizeScope("  progress_review.enabled ")).toBe(
      "progress_review.enabled",
    );
    for (const root of [".", "./", "/", ""])
      expect(normalizeScope(root)).toBe(".");
    expect(normalizeScope("A")).not.toBe(normalizeScope("a"));
  });

  it("reads one cause however it is spelled", () => {
    expect(normalizeCause(" Missing_Test  Owner ")).toBe("missing-test-owner");
  });
});

describe("finding identity", () => {
  it("is the same for equivalent spellings and different for another cause", () => {
    const a = findingId("example/app", "m", "./x/", "Stale_Default");
    const b = findingId("Example/App", "m", "x", "stale-default");
    expect(a).toBe(b);
    expect(a.startsWith("f1:")).toBe(true);
    expect(findingId("example/app", "m", "x", "other")).not.toBe(a);
    expect(findingId("example/app", "n", "x", "stale-default")).not.toBe(a);
  });
});

describe("canonical JSON", () => {
  it("sorts keys so equal values digest alike", () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(
      '{"a":[2,{"c":2,"d":1}],"b":1}',
    );
    expect(digestOf({ a: 1, b: 2 })).toBe(digestOf({ b: 2, a: 1 }));
    expect(digestOf({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("spellings that must and must not merge", () => {
  it("drops current-directory segments inside a scope", () => {
    for (const spelling of ["a/./b", "a/././b", "./a/b/.", "a\\.\\b"])
      expect(normalizeScope(spelling)).toBe("a/b");
    expect(normalizeScope("./.")).toBe(".");
  });

  it("keeps the path case of a host other than GitHub", () => {
    expect(normalizeRepository("https://Git.Example.com/team/App.git")).toBe(
      "git.example.com/team/App",
    );
    expect(normalizeRepository("git@git.example.com:team/app.git")).toBe(
      "git.example.com/team/app",
    );
    expect(normalizeRepository("https://GitHub.com/Example/App")).toBe(
      "example/app",
    );
  });
});
