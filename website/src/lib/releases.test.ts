import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PRODUCT_CHANGELOGS } from "./data/index.ts";
import { parseProductChangelogs } from "./data/whats-new.ts";
import { markdownOptions } from "./markdown-options.ts";
import { releaseTag } from "./releases.ts";

const repoRoot = join(import.meta.dir, "../../..");

test("What's new merges and renders entries from all three product changelogs (plugin, harness, hub)", async () => {
  expect(PRODUCT_CHANGELOGS.map((p) => p.file)).toEqual([
    "CHANGELOG.md",
    "packages/harness/CHANGELOG.md",
    "packages/hub/CHANGELOG.md",
  ]);
  for (const source of PRODUCT_CHANGELOGS) {
    const full = join(repoRoot, source.file);
    expect(existsSync(full), source.file).toBe(true);
    expect(readFileSync(full, "utf8")).toContain("## [Unreleased]");
  }

  const pluginMd = `# Changelog

Intro paragraph.

## [Unreleased]

## [0.500.0] - 2027-01-10

### Added

- Plugin multi-product changelog skill.
`;
  const harnessMd = `# Changelog

## [Unreleased]

## [0.500.0] - 2027-01-11

### Added

- Standalone jig CLI version flag.
`;
  const hubMd = `# Changelog

## [Unreleased]

## [0.500.0] - 2027-01-12

### Added

- Hub operator release status view.
`;

  const merged = parseProductChangelogs([
    {
      product: "plugin",
      label: "Plugin",
      tagPrefix: "v",
      file: "CHANGELOG.md",
      markdown: pluginMd,
    },
    {
      product: "harness",
      label: "jig",
      tagPrefix: "harness-v",
      file: "packages/harness/CHANGELOG.md",
      markdown: harnessMd,
    },
    {
      product: "hub",
      label: "Hub",
      tagPrefix: "hub-v",
      file: "packages/hub/CHANGELOG.md",
      markdown: hubMd,
    },
  ]);

  const released = merged.releases.filter((r) => !r.unreleased);
  expect(released.map(releaseTag)).toEqual([
    "hub-v0.500.0",
    "harness-v0.500.0",
    "v0.500.0",
  ]);
  expect(released.map((r) => r.productLabel)).toEqual(["Hub", "jig", "Plugin"]);

  const options = markdownOptions({ root: repoRoot });
  const renderer = await options.processor.createRenderer(options);
  const renderedHtml = await Promise.all(
    released.map(async (r) => {
      const fileURL = pathToFileURL(
        join(repoRoot, r.sourceFile ?? "CHANGELOG.md"),
      );
      const renderedPart = await renderer.render(r.parts[0]?.body ?? "", {
        fileURL,
      });
      return {
        tag: releaseTag(r),
        product: r.productLabel,
        html: renderedPart.code,
      };
    }),
  );

  expect(renderedHtml[0]?.html).toContain("Hub operator release status view.");
  expect(renderedHtml[1]?.html).toContain("Standalone jig CLI version flag.");
  expect(renderedHtml[2]?.html).toContain(
    "Plugin multi-product changelog skill.",
  );
});

test("website data/index.ts changelog() reads each of the three distinct product changelog files", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jig-site-cl-"));
  try {
    const files: Record<string, string> = {
      "CHANGELOG.md":
        "# Changelog\n\n## [Unreleased]\n\n## [0.500.0] - 2027-01-10\n\n### Added\n\n- Unique plugin entry.\n",
      "packages/harness/CHANGELOG.md":
        "# Changelog\n\n## [Unreleased]\n\n## [0.500.0] - 2027-01-11\n\n### Added\n\n- Unique harness entry.\n",
      "packages/hub/CHANGELOG.md":
        "# Changelog\n\n## [Unreleased]\n\n## [0.500.0] - 2027-01-12\n\n### Added\n\n- Unique hub entry.\n",
    };
    for (const [rel, text] of Object.entries(files)) {
      const full = join(scratch, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text);
    }
    const indexPath = join(import.meta.dir, "data", "index.ts");
    const run = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { changelog } from ${JSON.stringify(indexPath)}; console.log(JSON.stringify(changelog().releases.filter((r) => !r.unreleased).map((r) => ({ product: r.product, sourceFile: r.sourceFile, body: r.parts[0]?.body ?? "" }))));`,
      ],
      {
        cwd: repoRoot,
        env: { ...process.env, JIG_REPO_ROOT: scratch },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    const items = JSON.parse(run.stdout.toString()) as {
      product: string;
      sourceFile: string;
      body: string;
    }[];
    expect(items.map((i) => i.product)).toEqual(["hub", "harness", "plugin"]);
    expect(items.find((i) => i.product === "hub")?.body).toContain(
      "Unique hub entry.",
    );
    expect(items.find((i) => i.product === "harness")?.body).toContain(
      "Unique harness entry.",
    );
    expect(items.find((i) => i.product === "plugin")?.body).toContain(
      "Unique plugin entry.",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
