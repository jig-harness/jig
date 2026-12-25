// Scope: tracked/non-ignored Markdown, excluding consumer templates, test
// fixtures (`fixtures/` and `fixture/` directories) and the frozen seeds. Ignored local workspaces are not content.
// A relative link must name a file or folder that exists; URLs, `mailto:`
// and anchors are not followed. A relative link in a released section of
// CHANGELOG.md (any `## [version]` section but Unreleased) is history: it
// names the page as that release shipped it and may be gone from today's
// tree. Exit 1 on a broken link, 2 when there is no Markdown file to check.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cli } from "../lib/cli.ts";
import { fenceAfter, markdownFiles } from "../lib/files.ts";
import { decode, markdownLinks } from "../lib/markdown-links.ts";
import {
  couldNotCheck,
  type Finding,
  repoPath,
  reportFindings,
} from "../lib/findings.ts";

const RULE = "md-links";

/**
 * The 1-based lines under a released `## [version]` heading of CHANGELOG.md,
 * where a relative link is history. A heading inside a fenced block is text.
 */
function releasedLines(content: string): Set<number> {
  const lines = new Set<number>();
  let fence: string | undefined;
  let released = false;
  content.split("\n").forEach((text, index) => {
    fence = fenceAfter(fence, text);
    if (fence === undefined) {
      const heading = /^## \[([^\]]+)\]/.exec(text);
      if (heading) released = heading[1] !== "Unreleased";
      else if (/^##\s/.test(text)) released = false;
    }
    if (released) lines.add(index + 1);
  });
  return lines;
}

export function checkLinks(root = "."): number {
  const files = markdownFiles(root, [
    "templates",
    "fixtures",
    "fixture",
    "seeds",
  ]);
  if (!files.length)
    return couldNotCheck(RULE, `no Markdown file under ${root}`);
  const findings: Finding[] = [];
  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const historical =
      repoPath(root, file) === "CHANGELOG.md"
        ? releasedLines(content)
        : undefined;
    for (const { target, line } of markdownLinks(content)) {
      if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
      const path = target.split(/[?#]/)[0] ?? "";
      if (
        path &&
        !existsSync(join(dirname(file), decode(path))) &&
        !historical?.has(line)
      )
        findings.push({
          rule: RULE,
          file: repoPath(root, file),
          line,
          problem: `broken link to ${target}`,
          remedy:
            "point the link at an existing file, relative to this document's folder, or remove it",
        });
    }
  }
  if (findings.length) {
    reportFindings(findings);
    return 1;
  }
  console.log(
    `${RULE}: OK — ${files.length} Markdown files; every relative link resolves (URLs and anchors are not followed; templates, fixtures and seeds are skipped)`,
  );
  return 0;
}
if (import.meta.main) cli(() => checkLinks(process.argv[2]));
