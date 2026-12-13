import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configuredRepoIconPath,
  readRepoIconFile,
  resolveRepoIcon,
} from "../repo-icon.ts";
import { isRepoIconDataUrl, MAX_REPO_ICON_BYTES } from "../repo-icon-url.ts";

const VALID_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>';

// Minimal 1x1 transparent PNG.
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

const dirs: string[] = [];

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-repo-icon-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("isRepoIconDataUrl", () => {
  test("accepts valid base64 SVG and PNG data URIs", () => {
    expect(
      isRepoIconDataUrl(
        `data:image/svg+xml;base64,${Buffer.from(VALID_SVG).toString("base64")}`,
      ),
    ).toBe(true);
    expect(
      isRepoIconDataUrl(
        `data:image/png;base64,${VALID_PNG.toString("base64")}`,
      ),
    ).toBe(true);
  });

  test("rejects arbitrary URLs, other MIME types, and oversized payloads", () => {
    expect(isRepoIconDataUrl("https://example.com/icon.png")).toBe(false);
    expect(isRepoIconDataUrl("javascript:alert(1)")).toBe(false);
    expect(isRepoIconDataUrl("data:text/html;base64,PHNjcmlwdD4=")).toBe(false);
    expect(isRepoIconDataUrl("data:image/svg+xml,<svg/>")).toBe(false);
    expect(
      isRepoIconDataUrl(
        `data:image/png;base64,${"A".repeat(Math.ceil((MAX_REPO_ICON_BYTES + 1) / 3) * 4 + 4)}`,
      ),
    ).toBe(false);
  });
});

describe("resolveRepoIcon", () => {
  test("auto-detects root favicon.svg ahead of other standard paths", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "public"), { recursive: true });
    writeFileSync(join(repo, "public/apple-touch-icon.png"), VALID_PNG);
    writeFileSync(join(repo, "favicon.svg"), VALID_SVG);

    const uri = resolveRepoIcon(repo);
    expect(uri).toStartWith("data:image/svg+xml;base64,");
    expect(isRepoIconDataUrl(uri)).toBe(true);
  });

  test("falls back through public/favicon.svg and apple-touch-icon.png", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "public"), { recursive: true });
    writeFileSync(join(repo, "public/apple-touch-icon.png"), VALID_PNG);

    expect(resolveRepoIcon(repo)).toStartWith("data:image/png;base64,");

    writeFileSync(join(repo, "public/favicon.svg"), VALID_SVG);
    expect(resolveRepoIcon(repo)).toStartWith("data:image/svg+xml;base64,");
  });

  test("uses explicit repository.icon override without falling back when invalid", () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "brand"), { recursive: true });
    writeFileSync(join(repo, "favicon.svg"), VALID_SVG);
    writeFileSync(join(repo, "brand/mark.png"), VALID_PNG);

    expect(
      configuredRepoIconPath({ repository: { icon: "brand/mark.png" } }),
    ).toBe("brand/mark.png");
    expect(
      resolveRepoIcon(repo, { repository: { icon: "brand/mark.png" } }),
    ).toStartWith("data:image/png;base64,");
    expect(
      resolveRepoIcon(repo, { repository: { icon: "brand/missing.png" } }),
    ).toBeUndefined();
  });

  test("rejects traversal, absolute paths, and symlinks escaping the repository", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    const secret = join(outside, "outside.svg");
    writeFileSync(secret, VALID_SVG);
    symlinkSync(secret, join(repo, "favicon.svg"));

    expect(readRepoIconFile(repo, secret)).toBeNull();
    expect(readRepoIconFile(repo, "../outside.svg")).toBeNull();
    expect(resolveRepoIcon(repo)).toBeUndefined();
  });

  test("rejects oversized files and invalid image contents", () => {
    const repo = tempRepo();
    writeFileSync(join(repo, "favicon.png"), "not a png");
    expect(readRepoIconFile(repo, "favicon.png")).toBeNull();

    writeFileSync(join(repo, "favicon.svg"), "<html>not an svg</html>");
    expect(readRepoIconFile(repo, "favicon.svg")).toBeNull();

    const oversized = `<svg>${"a".repeat(MAX_REPO_ICON_BYTES + 100)}</svg>`;
    writeFileSync(join(repo, "icon.svg"), oversized);
    expect(readRepoIconFile(repo, "icon.svg")).toBeNull();
  });
});
