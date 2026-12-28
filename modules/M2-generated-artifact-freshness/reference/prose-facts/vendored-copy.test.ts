import { afterAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  MARKDOWN_OPTIONS,
  RENDER_KINDS,
} from "../../../../lib/markdown-code.ts";
import {
  expectSpawnExit,
  expectSpawnExitNot,
  expectSpawnKilled,
} from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { withoutLeakyGitEnv } from "../../../../plugin/shared/guarded-git-spawn.ts";

const repoRoot = fs.realpathSync.native(
  resolve(import.meta.dir, "../../../.."),
);
const proseRel =
  "modules/M2-generated-artifact-freshness/reference/prose-facts";
const tempRoot = fs.realpathSync.native(
  fs.mkdtempSync(join(tmpdir(), "jig-prose-facts-copy-")),
);
const emptyHome = join(tempRoot, "empty-home");
fs.mkdirSync(emptyHome);
afterAll(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

const TEST_TIMEOUT_MS = 45_000;
const RUN_BUDGET_MS = 35_000;
const SUBPROCESS_TIMEOUT_MS = 10_000;

const REF_SPLIT = /(\0\d+\0)/;
const REF_TOKEN = /^\0(\d+)\0$/;
const UNSUPPORTED_BULLET_MARKER = /^( {0,3}[*+][ \t]+| {1,3}-[ \t]+|-\t+)/gm;
const INLINE_HTML_COMMENT = /^<!--(?:>|->|[\s\S]*-->)$/;
const BLOCK_NODE_KINDS = new Set([
  "heading",
  "paragraph",
  "blockquote",
  "code",
  "list",
  "listItem",
  "hr",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
  "html",
]);
const STRIPPED_RUNTIME_ENV =
  /^(?:NODE_PATH|NODE_OPTIONS|BUN_.*|HOME|USERPROFILE|XDG_CONFIG_HOME|XDG_CACHE_HOME)$/i;

interface MdNode {
  kind: string;
  meta: Record<string, unknown> | undefined;
  children: MdNode[];
  text: string;
}

function chooseSentinel(source: string): string {
  for (let code = 0xe000; code <= 0xf8ff; code++) {
    const ch = String.fromCharCode(code);
    if (!source.includes(ch)) return ch;
  }
  throw new Error("no unused sentinel code point available");
}

function parseMarkdown(markdown: string): MdNode[] {
  const nodes: MdNode[] = [];
  const ref = (node: MdNode): string => `\0${nodes.push(node) - 1}\0`;
  const textNode = (text: string): MdNode => ({
    kind: "text",
    meta: undefined,
    children: [],
    text,
  });
  const childrenOf = (rendered: string | undefined): MdNode[] => {
    if (!rendered) return [];
    const out: MdNode[] = [];
    for (const part of rendered.split(REF_SPLIT)) {
      if (!part) continue;
      const match = REF_TOKEN.exec(part);
      out.push(match ? (nodes[Number(match[1])] as MdNode) : textNode(part));
    }
    return out;
  };
  const callbacks: Record<
    string,
    (children: string | undefined, meta?: Record<string, unknown>) => string
  > = {
    text: (text) => ref(textNode(text ?? "")),
  };
  for (const kind of RENDER_KINDS) {
    callbacks[kind] = (children, meta) =>
      ref({ kind, meta, children: childrenOf(children), text: "" });
  }
  return childrenOf(
    Bun.markdown.render(
      markdown,
      callbacks as Parameters<typeof Bun.markdown.render>[1],
      MARKDOWN_OPTIONS,
    ),
  );
}

function rawText(nodes: readonly MdNode[]): string {
  return nodes.map((n) => n.text + rawText(n.children)).join("");
}

function visibleText(nodes: readonly MdNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === "html") return "";
      if (n.kind === "text")
        return INLINE_HTML_COMMENT.test(n.text) ? "" : n.text;
      return visibleText(n.children);
    })
    .join("");
}

function hasVisibleList(nodes: readonly MdNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "code" || node.kind === "html") continue;
    if (node.kind === "list" || hasVisibleList(node.children)) return true;
  }
  return false;
}

/** Extract the visible top-level Markdown blocks under an exact level-2 heading. */
function readSectionNodes(nodes: readonly MdNode[], heading: string): MdNode[] {
  const matches: number[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (
      node?.kind === "heading" &&
      node.meta?.level === 2 &&
      visibleText(node.children).trim() === heading
    ) {
      matches.push(i);
    }
  }
  if (matches.length === 0)
    throw new Error(`README.md is missing \`## ${heading}\``);
  if (matches.length > 1)
    throw new Error(`README.md has duplicate \`## ${heading}\` headings`);
  const start = (matches[0] ?? 0) + 1;
  let end = nodes.length;
  for (let i = start; i < nodes.length; i++) {
    const node = nodes[i];
    if (
      node?.kind === "heading" &&
      typeof node.meta?.level === "number" &&
      node.meta.level <= 2
    ) {
      end = i;
      break;
    }
  }
  return nodes.slice(start, end);
}

function extractListItemPath(item: MdNode, sentinel: string): string {
  const inlines =
    item.children.length === 1 && item.children[0]?.kind === "paragraph"
      ? item.children[0].children
      : item.children;
  if (inlines.some((child) => BLOCK_NODE_KINDS.has(child.kind))) {
    throw new Error(
      `Unsupported list entry in \`## Vendoring\`: ${JSON.stringify(rawText(item.children).replaceAll(sentinel, ""))}`,
    );
  }
  const first = inlines[0];
  if (first?.kind !== "codespan") {
    throw new Error(
      `Unsupported list entry in \`## Vendoring\`: ${JSON.stringify(rawText(inlines).replaceAll(sentinel, ""))}`,
    );
  }
  const entry = rawText(first.children);
  if (!entry) throw new Error("Empty code span in `## Vendoring` list item");
  const rest = inlines[1];
  if (
    rest !== undefined &&
    (rest.kind !== "text" || !/^[ \t\r\n]/.test(rest.text))
  ) {
    throw new Error(
      `Unsupported list entry in \`## Vendoring\`: ${JSON.stringify(rawText(inlines).replaceAll(sentinel, ""))}`,
    );
  }
  return entry;
}

/**
 * Extract the repository-relative file list from the visible Markdown lists in
 * the README's `## Vendoring` section, ignoring HTML comments and code blocks
 * and rejecting any visible list item that does not use `- \`path\``.
 */
function readVendoredList(readme: string): string[] {
  const sentinel = chooseSentinel(readme);
  const tagged = readme.replace(UNSUPPORTED_BULLET_MARKER, `$1${sentinel}`);
  const section = readSectionNodes(parseMarkdown(tagged), "Vendoring");
  const entries: string[] = [];
  for (const node of section) {
    if (node.kind === "code" || node.kind === "html") continue;
    if (node.kind === "list") {
      if (node.meta?.ordered === true) {
        throw new Error("Unsupported ordered list in `## Vendoring`");
      }
      for (const item of node.children) {
        if (item.kind === "listItem") {
          entries.push(extractListItemPath(item, sentinel));
        }
      }
      continue;
    }
    if (hasVisibleList(node.children)) {
      throw new Error("Unsupported nested or quoted list in `## Vendoring`");
    }
  }
  return entries;
}

/**
 * Validate that every listed path is a unique canonical POSIX repository-relative
 * file path (no leading `./`, `..`, backslashes, drive prefixes, or case collisions).
 */
function canonicalVendoredPaths(
  entries: readonly string[],
  root: string,
): string[] {
  const seen = new Set<string>();
  const canonical: string[] = [];
  for (const rel of entries) {
    if (
      rel === "" ||
      rel.trim() !== rel ||
      rel.includes("\\") ||
      /^[A-Za-z]:/.test(rel) ||
      isAbsolute(rel) ||
      posix.isAbsolute(rel)
    ) {
      throw new Error(`Non-canonical vendored path: ${JSON.stringify(rel)}`);
    }
    const normalized = posix.normalize(rel);
    if (
      normalized !== rel ||
      normalized === "." ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      normalized.startsWith("/")
    ) {
      throw new Error(`Non-canonical vendored path: ${JSON.stringify(rel)}`);
    }
    const src = resolve(root, rel);
    const back = relative(root, src).split(sep).join("/");
    if (back !== rel) {
      throw new Error(
        `Vendored path ${JSON.stringify(rel)} resolved to ${JSON.stringify(back)}`,
      );
    }
    const key = rel.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`Duplicate vendored path: ${JSON.stringify(rel)}`);
    }
    seen.add(key);
    canonical.push(rel);
  }
  return canonical;
}

/** Extract visible `bun <script>.ts` paths invoked in the CI wiring section. */
function readCiSnippetScripts(readme: string): string[] {
  const section = readSectionNodes(
    parseMarkdown(readme),
    "CI wiring and the promotion path",
  );
  return [
    ...visibleText(section).matchAll(/\bbun[ \t]+([^\s"'`]+\.ts)\b/g),
  ].map((m) => m[1] ?? "");
}

/** Build a subprocess env stripped of Git routing, module-resolution, and Bun overrides. */
function isolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  homeDir: string,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(withoutLeakyGitEnv(baseEnv))) {
    if (value !== undefined && !STRIPPED_RUNTIME_ENV.test(key))
      clean[key] = value;
  }
  clean.HOME = homeDir;
  clean.USERPROFILE = homeDir;
  clean.XDG_CONFIG_HOME = homeDir;
  clean.XDG_CACHE_HOME = homeDir;
  return clean;
}

/** Ensure `dir` is outside `checkoutRoot` and has no dependency-bearing ancestors. */
function assertNoDependencyAncestors(dir: string, checkoutRoot: string): void {
  const realDir = fs.realpathSync.native(dir);
  const realCheckout = fs.realpathSync.native(checkoutRoot);
  expect(
    realDir === realCheckout || realDir.startsWith(realCheckout + sep),
    `${realDir} must live outside ${realCheckout}`,
  ).toBe(false);
  let cur = realDir;
  for (;;) {
    for (const marker of ["node_modules", "package.json", "bunfig.toml"]) {
      expect(
        fs.existsSync(join(cur, marker)),
        `unexpected ${marker} in ancestor ${cur}`,
      ).toBe(false);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
}

test("readVendoredList rejects unsupported list syntax", () => {
  expect(
    readVendoredList(
      "## Vendoring\n\n- `lib/cli.ts`\n- `lib/files.ts` (note)\n",
    ),
  ).toEqual(["lib/cli.ts", "lib/files.ts"]);

  for (const bad of [
    "## Vendoring\n\n* `lib/missing.ts`\n",
    "## Vendoring\n\n+ `lib/missing.ts`\n",
    "## Vendoring\n\n  - `lib/missing.ts`\n",
    "## Vendoring\n\n1. `lib/missing.ts`\n",
    "## Vendoring\n\n- lib/missing.ts\n",
    "## Vendoring\n\n- [`lib/missing.ts`](lib/missing.ts)\n",
    "## Vendoring\n\n- `lib/missing.ts`extra\n",
    "## Vendoring\n\n- <!-- `lib/cli.ts` -->\n",
    "## Vendoring\n\n- `lib/cli.ts`\n  - `lib/files.ts`\n",
    "## Vendoring\n\n> - `lib/cli.ts`\n",
    "## Other\n\n- `lib/cli.ts`\n",
    "## Vendoring\n\n- `lib/cli.ts`\n\n## Vendoring\n\n- `lib/files.ts`\n",
  ]) {
    expect(() => readVendoredList(bad), bad).toThrow();
  }
});

test("readVendoredList ignores HTML comments and code fences", () => {
  expect(
    readVendoredList(
      "## Vendoring\n\n- `lib/a.ts`\n<!-- - `lib/cli.ts` -->\n- `lib/b.ts`\n",
    ),
  ).toEqual(["lib/a.ts", "lib/b.ts"]);

  expect(
    readVendoredList(
      "## Vendoring\n\n- `lib/a.ts`\n<!--\n- `lib/cli.ts`\n-->\n- `lib/b.ts`\n",
    ),
  ).toEqual(["lib/a.ts", "lib/b.ts"]);

  expect(
    readVendoredList(
      "## Vendoring\n\n```markdown\n- `lib/cli.ts`\n- `lib/files.ts`\n```\n",
    ),
  ).toEqual([]);

  expect(
    readVendoredList("## Vendoring\n\n~~~\n- `lib/cli.ts`\n~~~\n"),
  ).toEqual([]);

  expect(readVendoredList("## Vendoring\n\n    - `lib/cli.ts`\n")).toEqual([]);

  expect(
    readVendoredList(
      "<!--\n## Vendoring\n\n- `lib/hidden.ts`\n-->\n\n## Vendoring\n\n- `lib/cli.ts`\n",
    ),
  ).toEqual(["lib/cli.ts"]);

  for (const hiddenHeading of [
    "<!--\n## Vendoring\n\n- `lib/cli.ts`\n-->\n",
    "```markdown\n## Vendoring\n\n- `lib/cli.ts`\n```\n",
  ]) {
    expect(() => readVendoredList(hiddenHeading), hiddenHeading).toThrow();
  }
});

test("canonicalVendoredPaths rejects non-canonical and duplicate spellings", () => {
  expect(canonicalVendoredPaths(["lib/cli.ts", "LICENSE"], repoRoot)).toEqual([
    "lib/cli.ts",
    "LICENSE",
  ]);

  for (const bad of [
    ["./lib/cli.ts"],
    ["lib//cli.ts"],
    ["lib/./cli.ts"],
    ["lib/vendor/../cli.ts"],
    ["lib\\cli.ts"],
    ["/lib/cli.ts"],
    ["C:/lib/cli.ts"],
    ["lib/cli.ts/"],
    ["lib/cli.ts", "lib/cli.ts"],
    ["lib/cli.ts", "./lib/cli.ts"],
    ["lib/cli.ts", "LIB/cli.ts"],
  ]) {
    expect(
      () => canonicalVendoredPaths(bad, repoRoot),
      bad.join(", "),
    ).toThrow();
  }
});

test("isolated runner refuses bare package imports even with NODE_PATH set", () => {
  const probeDir = join(tempRoot, "bare-import-probe");
  fs.mkdirSync(probeDir);
  assertNoDependencyAncestors(probeDir, repoRoot);
  const probeScript = join(probeDir, "probe.ts");
  fs.writeFileSync(
    probeScript,
    'import yaml from "js-yaml";\nconsole.log(typeof yaml.load);\n',
  );
  const env = isolatedEnv(
    {
      ...process.env,
      NODE_PATH: join(repoRoot, "node_modules"),
      BUN_INSTALL_CACHE_DIR: join(repoRoot, "node_modules"),
    },
    emptyHome,
  );
  const result = Bun.spawnSync(
    [process.execPath, "--no-install", "--no-env-file", probeScript],
    {
      cwd: probeDir,
      env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: SUBPROCESS_TIMEOUT_MS,
      killSignal: "SIGKILL",
    },
  );
  expectSpawnExitNot(result, 0, "bare package import probe");
  expect(result.stderr.toString()).toContain("js-yaml");
});

test("isolated runner kills a hanging subprocess within its timeout", () => {
  const started = performance.now();
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-install",
      "--no-env-file",
      "-e",
      "Bun.sleepSync(30_000)",
    ],
    {
      cwd: tempRoot,
      env: isolatedEnv(process.env, emptyHome),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 300,
      killSignal: "SIGKILL",
    },
  );
  expectSpawnKilled(result, "hanging subprocess");
  expect(performance.now() - started).toBeLessThan(10_000);
});

test(
  "a copy made strictly from the README's Vendoring list runs all four scripts on clean and failing inputs",
  () => {
    const readme = fs.readFileSync(join(import.meta.dir, "README.md"), "utf8");
    const listed = canonicalVendoredPaths(readVendoredList(readme), repoRoot);
    expect(listed.length).toBeGreaterThan(0);

    const copyRoot = join(tempRoot, "copy");
    fs.mkdirSync(copyRoot);
    assertNoDependencyAncestors(copyRoot, repoRoot);

    for (const rel of listed) {
      const src = resolve(repoRoot, rel);
      expect(fs.lstatSync(src).isFile(), `${rel} must name a file`).toBe(true);
      const dst = join(copyRoot, rel);
      fs.mkdirSync(dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }

    // Required license and attribution artifacts for Jig and bundled code.
    for (const required of [
      "LICENSE",
      "NOTICE",
      "lib/vendor/js-yaml.mjs",
      "lib/vendor/js-yaml.LICENSE",
    ]) {
      expect(
        fs.existsSync(join(copyRoot, required)),
        `${required} must be listed in \`## Vendoring\` and copied`,
      ).toBe(true);
    }

    // CI wiring examples in README.md must point at files listed and present in the copy.
    const listedSet = new Set(listed);
    const ciScripts = readCiSnippetScripts(readme);
    expect(ciScripts.length).toBeGreaterThanOrEqual(2);
    for (const scriptRel of ciScripts) {
      expect(
        listedSet.has(scriptRel),
        `CI example script ${scriptRel} must be listed in \`## Vendoring\``,
      ).toBe(true);
      expect(
        fs.existsSync(join(copyRoot, scriptRel)),
        `CI example script ${scriptRel} missing from vendored copy`,
      ).toBe(true);
    }

    const workDir = join(tempRoot, "fixture");
    fs.cpSync(join(import.meta.dir, "fixture"), workDir, { recursive: true });
    assertNoDependencyAncestors(workDir, repoRoot);
    fs.writeFileSync(
      join(workDir, "broken-path.md"),
      "See [missing](guides/does-not-exist.md).\n",
    );

    const env = isolatedEnv(process.env, emptyHome);
    const deadline = performance.now() + RUN_BUDGET_MS;

    const run = (script: string, args: string[], expectedExit: number) => {
      const scriptPath = join(copyRoot, proseRel, script);
      expect(
        fs.existsSync(scriptPath),
        `${script} missing from README list`,
      ).toBe(true);
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) {
        throw new Error(
          `vendored-copy test exceeded ${RUN_BUDGET_MS}ms budget before running ${script}`,
        );
      }
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--no-install",
          "--no-env-file",
          scriptPath,
          ...args,
        ],
        {
          cwd: workDir,
          env,
          stdout: "pipe",
          stderr: "pipe",
          timeout: Math.min(SUBPROCESS_TIMEOUT_MS, remaining),
          killSignal: "SIGKILL",
        },
      );
      expectSpawnExit(
        result,
        expectedExit,
        `${script} (expected ${expectedExit})`,
      );
      return {
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
      };
    };

    // Clean runs (exit 0).
    run("check-registered-facts.ts", ["facts.yaml", "instructions.md"], 0);
    run(
      "lint-derivable-counts.ts",
      ["--registry", "facts.yaml", "registered.md"],
      0,
    );
    run("check-stated-counts.ts", ["instructions.md", "guides", "guides"], 0);
    run("check-referenced-paths.ts", ["instructions.md"], 0);

    // Known-bad runs (exit 1) so early-exit-0 or lazy finding-path imports fail.
    const regFail = run(
      "check-registered-facts.ts",
      ["facts.yaml", "stated-drift.md"],
      1,
    );
    expect(regFail.stderr).toContain("7 guides total");

    const lintFail = run("lint-derivable-counts.ts", ["tallies.md"], 1);
    expect(lintFail.stderr).toContain("[derivable-count]");
    expect(lintFail.stderr).toContain("6 passes");

    const lintWithRegistryFail = run(
      "lint-derivable-counts.ts",
      ["--registry", "facts.yaml", "tallies.md"],
      1,
    );
    expect(lintWithRegistryFail.stderr).toContain("[derivable-count]");
    expect(lintWithRegistryFail.stderr).toContain("6 passes");

    const statedFail = run(
      "check-stated-counts.ts",
      ["stated-drift.md", "guides", "guides"],
      1,
    );
    expect(statedFail.stderr).toContain("7 guides total");

    const pathFail = run("check-referenced-paths.ts", ["broken-path.md"], 1);
    expect(pathFail.stderr).toContain("guides/does-not-exist.md");
  },
  TEST_TIMEOUT_MS,
);
