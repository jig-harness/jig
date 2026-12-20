import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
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
} from "../../../tools/packages/harness/test-support/repo-icon.ts";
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
  });

  test("accepts a payload at the byte cap and rejects one byte over", () => {
    // 65536 decoded bytes: 3 * 21845 bytes unpadded plus one padded byte.
    const atCap = `${"A".repeat(87_382)}==`;
    // 65537 decoded bytes: 3 * 21845 bytes unpadded plus two padded bytes.
    const overCap = `${"A".repeat(87_383)}=`;
    expect(atCap.length % 4).toBe(0);
    expect(overCap.length % 4).toBe(0);
    expect(isRepoIconDataUrl(`data:image/png;base64,${atCap}`)).toBe(true);
    expect(isRepoIconDataUrl(`data:image/png;base64,${overCap}`)).toBe(false);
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

  test("treats a blank or wrong-typed override as declared, not absent", () => {
    const repo = tempRepo();
    writeFileSync(join(repo, "favicon.svg"), VALID_SVG);

    // Absent: the conventional paths are scanned.
    expect(configuredRepoIconPath({})).toBeUndefined();
    expect(configuredRepoIconPath({ repository: {} })).toBeUndefined();
    // Null reads as not set, the way every configuration field does.
    expect(
      configuredRepoIconPath({ repository: { icon: null } }),
    ).toBeUndefined();
    expect(resolveRepoIcon(repo, { repository: {} })).toStartWith(
      "data:image/svg+xml;base64,",
    );
    // Declared but malformed: no icon, and no silent conventional fallback.
    expect(configuredRepoIconPath({ repository: { icon: "  " } })).toBeNull();
    expect(configuredRepoIconPath({ repository: { icon: 3 } })).toBeNull();
    expect(
      resolveRepoIcon(repo, { repository: { icon: "  " } }),
    ).toBeUndefined();
    expect(resolveRepoIcon(repo, { repository: { icon: 3 } })).toBeUndefined();
  });

  test("rejects traversal, absolute paths, and symlinks escaping the repository", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    const secret = join(outside, "outside.svg");
    writeFileSync(secret, VALID_SVG);
    symlinkSync(secret, join(repo, "favicon.svg"));

    expect(readRepoIconFile(repo, secret)).toBeNull();
    expect(readRepoIconFile(repo, "../outside.svg")).toBeNull();
    // A parent segment is refused even when it stays inside the repository.
    writeFileSync(join(repo, "mark.svg"), VALID_SVG);
    expect(readRepoIconFile(repo, "brand/../mark.svg")).toBeNull();
    expect(resolveRepoIcon(repo)).toBeUndefined();
  });

  test("refuses a parent directory swapped for a link before the open", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    writeFileSync(join(outside, "favicon.svg"), VALID_SVG);
    mkdirSync(join(repo, "public"));
    writeFileSync(join(repo, "public", "favicon.svg"), VALID_SVG);
    const declared = join(repo, "public", "favicon.svg");
    expect(readRepoIconFile(repo, "public/favicon.svg")).toStartWith(
      "data:image/svg+xml;base64,",
    );

    // A parent swapped for a link in the one window that is not atomic: after
    // the candidate was resolved inside the repository, before it is opened.
    const uri = readRepoIconFile(repo, "public/favicon.svg", {
      beforeOpen: () => {
        renameSync(join(repo, "public"), join(repo, "hidden"));
        symlinkSync(outside, join(repo, "public"));
      },
    });

    expect(uri).toBeNull();
    // The open followed the link: the file at the declared path is now the
    // outside one, which is exactly what the read must not embed.
    expect(realpathSync.native(declared)).toBe(
      realpathSync.native(join(outside, "favicon.svg")),
    );
  });

  test("refuses the outside file when the path is put back inside after the open", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    writeFileSync(join(outside, "favicon.svg"), VALID_SVG);
    mkdirSync(join(repo, "public"));
    writeFileSync(join(repo, "public", "favicon.svg"), VALID_SVG);

    // The window the open leaves open for a path resolved again: the parent
    // is put back inside after the open followed the link out, so a path
    // resolved now leads inside to a different file than the descriptor's.
    const uri = readRepoIconFile(repo, "public/favicon.svg", {
      beforeOpen: () => {
        renameSync(join(repo, "public"), join(repo, "hidden"));
        symlinkSync(outside, join(repo, "public"));
      },
      afterOpen: () => {
        renameSync(join(repo, "public"), join(repo, "away"));
        renameSync(join(repo, "hidden"), join(repo, "public"));
      },
    });

    expect(uri).toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "refuses the outside path an open descriptor names, even when the file is also linked inside the root",
    () => {
      // This pins the descriptor's own path where the platform exposes one.
      const repo = tempRepo();
      const outside = tempRepo();
      const secret = join(outside, "favicon.svg");
      writeFileSync(secret, VALID_SVG);
      mkdirSync(join(repo, "public"));
      // The same file, linked inside the root before the call, so its device
      // and inode are the ones the contained path had.
      linkSync(secret, join(repo, "public", "favicon.svg"));

      const uri = readRepoIconFile(repo, "public/favicon.svg", {
        beforeOpen: () => {
          renameSync(join(repo, "public"), join(repo, "hidden"));
          symlinkSync(outside, join(repo, "public"));
        },
      });

      // The descriptor's own path is outside, so the read is refused even
      // though the opened file's identity matches a file the root held.
      expect(uri).toBeNull();
    },
  );

  test("refuses where the platform exposes no view of an open file's path", () => {
    const repo = tempRepo();
    const outside = tempRepo();
    writeFileSync(join(outside, "favicon.svg"), VALID_SVG);
    mkdirSync(join(repo, "public"));
    writeFileSync(join(repo, "public", "favicon.svg"), VALID_SVG);

    // The containment cannot be established without the descriptor's own
    // path, so even a regular icon the resolution accepted is refused
    // rather than authorized from the path resolved before the open.
    expect(
      readRepoIconFile(repo, "public/favicon.svg", {
        descriptorPath: () => null,
      }),
    ).toBeNull();

    // A parent swapped for an outside link in the window between the
    // containment resolution and the open is therefore not followed out.
    const uri = readRepoIconFile(repo, "public/favicon.svg", {
      beforeOpen: () => {
        renameSync(join(repo, "public"), join(repo, "hidden"));
        symlinkSync(outside, join(repo, "public"));
      },
      descriptorPath: () => null,
    });

    expect(uri).toBeNull();
  });

  test.skipIf(process.platform === "win32")(
    "refuses a FIFO put in the path's place before the open, without waiting for a writer",
    () => {
      // A named pipe needs mkfifo, which Windows has no equivalent of.
      const repo = tempRepo();
      writeFileSync(join(repo, "favicon.svg"), VALID_SVG);

      const uri = readRepoIconFile(repo, "favicon.svg", {
        beforeOpen: (fileReal) => {
          rmSync(fileReal);
          const made = spawnSync("mkfifo", [fileReal]);
          expect(made.status).toBe(0);
        },
      });

      expect(uri).toBeNull();
    },
  );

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

  test("a PNG with only its signature is not an image, so later candidates win", () => {
    const repo = tempRepo();
    // Truncated ahead of the valid lower-priority icon: the scan moves on.
    writeFileSync(
      join(repo, "apple-touch-icon.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    );
    writeFileSync(join(repo, "favicon.png"), VALID_PNG);
    expect(resolveRepoIcon(repo)).toStartWith("data:image/png;base64,");
    expect(readRepoIconFile(repo, "apple-touch-icon.png")).toBeNull();
  });

  test("accepts a self-closing SVG root and rejects text that only mentions SVG", () => {
    const repo = tempRepo();
    writeFileSync(
      join(repo, "favicon.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"/>',
    );
    expect(readRepoIconFile(repo, "favicon.svg")).toStartWith(
      "data:image/svg+xml;base64,",
    );

    writeFileSync(
      join(repo, "favicon.svg"),
      "<html><!-- <svg></svg> --><body>x</body></html>",
    );
    expect(readRepoIconFile(repo, "favicon.svg")).toBeNull();

    writeFileSync(
      join(repo, "favicon.svg"),
      '<!-- made by hand -->\n<svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    expect(readRepoIconFile(repo, "favicon.svg")).toStartWith(
      "data:image/svg+xml;base64,",
    );
  });
});
