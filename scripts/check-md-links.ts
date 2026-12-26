// Scope: tracked/non-ignored Markdown, excluding consumer templates, test
// fixtures (`fixtures/` and `fixture/` directories) and the frozen seeds. Ignored local workspaces are not content.
// A relative link must name a file or folder that exists; URLs, `mailto:`
// and anchors are not followed. Reading all files shares a 60-second limit;
// exit 1 on a broken link, 2 when no Markdown file exists or reading fails.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { type BoundOptions, boundedMarkdown } from "../lib/bounded-markdown.ts";
import { cli } from "../lib/cli.ts";
import { markdownFiles, readRegularFile } from "../lib/files.ts";
import { decode, markdownLinks } from "../lib/markdown-links.ts";
import {
  couldNotCheck,
  type Finding,
  repoPath,
  reportFindings,
} from "../lib/findings.ts";

const RULE = "md-links";

const scanLinks = boundedMarkdown(
  import.meta.url,
  (d: { root: string; files: string[] }, onFile) => {
    const findings: Finding[] = [];
    for (const [i, file] of d.files.entries()) {
      onFile(i);
      for (const { target, line } of markdownLinks(readRegularFile(file))) {
        if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
        const path = target.split(/[?#]/)[0] ?? "";
        if (path && !existsSync(join(dirname(file), decode(path))))
          findings.push({
            rule: RULE,
            file: repoPath(d.root, file),
            line,
            problem: `broken link to ${target}`,
            remedy:
              "point the link at an existing file, relative to this document's folder, or remove it",
          });
      }
    }
    return findings;
  },
);

export async function checkLinks(
  root = ".",
  options?: BoundOptions,
): Promise<number> {
  const files = markdownFiles(root, [
    "templates",
    "fixtures",
    "fixture",
    "seeds",
  ]);
  if (!files.length)
    return couldNotCheck(RULE, `no Markdown file under ${root}`);
  const names = files.map((file) => repoPath(root, file));
  const outcome = await scanLinks({ root, files }, names, options);
  if (!outcome.ok) return couldNotCheck(RULE, outcome.reason);
  if (outcome.value.length) {
    reportFindings(outcome.value);
    return 1;
  }
  console.log(
    `${RULE}: OK — ${files.length} Markdown files; every relative link resolves (URLs and anchors are not followed; templates, fixtures and seeds are skipped)`,
  );
  return 0;
}
if (import.meta.main) cli(() => checkLinks(process.argv[2]));
