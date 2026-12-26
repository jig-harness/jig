// Scope: tracked/non-ignored Markdown, excluding consumer templates, test
// fixtures (`fixtures/` and `fixture/` directories) and the frozen seeds. Ignored local workspaces are not content.
// A relative link must name a file or folder that exists; URLs, `mailto:`
// and anchors are not followed. Reading and searching all files shares a
// 60-second time limit; exit 1 on a broken link, 2 when there is no Markdown
// file to check, when the limit passes, or when reading fails (with no partial
// findings printed).
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isMainThread } from "node:worker_threads";
import {
  type BoundedMarkdownOptions,
  formatBoundedMarkdownFailure,
  runBoundedMarkdown,
  runMarkdownWorker,
} from "../lib/bounded-markdown.ts";
import { cli } from "../lib/cli.ts";
import { markdownFiles } from "../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  repoPath,
  reportFindings,
} from "../lib/findings.ts";
import { decode, markdownLinks } from "../lib/markdown-links.ts";

const RULE = "md-links";

interface LinkFileEntry {
  path: string;
  repo: string;
}

interface LinkWorkInput {
  files: LinkFileEntry[];
}

runMarkdownWorker<LinkWorkInput, Finding[]>(RULE, (input, onFile) => {
  const findings: Finding[] = [];
  for (let i = 0; i < input.files.length; i++) {
    onFile(i);
    const entry = input.files[i];
    if (!entry) continue;
    const content = readFileSync(entry.path, "utf8");
    for (const { target, line } of markdownLinks(content)) {
      if (/^([a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
      const path = target.split(/[?#]/)[0] ?? "";
      if (path && !existsSync(join(dirname(entry.path), decode(path))))
        findings.push({
          rule: RULE,
          file: entry.repo,
          line,
          problem: `broken link to ${target}`,
          remedy:
            "point the link at an existing file, relative to this document's folder, or remove it",
        });
    }
  }
  return { kind: "ok", value: findings };
});

export async function checkLinks(
  root = ".",
  options?: BoundedMarkdownOptions,
): Promise<number> {
  const files = markdownFiles(root, [
    "templates",
    "fixtures",
    "fixture",
    "seeds",
  ]);
  if (!files.length)
    return couldNotCheck(RULE, `no Markdown file under ${root}`);
  const entries: LinkFileEntry[] = files.map((file) => ({
    path: resolve(file),
    repo: repoPath(root, file),
  }));
  const outcome = await runBoundedMarkdown<LinkWorkInput, Finding[]>(
    new URL(import.meta.url),
    RULE,
    { files: entries },
    entries.map((entry) => entry.repo),
    options,
  );
  if (!outcome.ok)
    return couldNotCheck(RULE, formatBoundedMarkdownFailure(outcome));
  const findings = outcome.value;
  if (findings.length) {
    reportFindings(findings);
    return 1;
  }
  console.log(
    `${RULE}: OK — ${files.length} Markdown files; every relative link resolves (URLs and anchors are not followed; templates, fixtures and seeds are skipped)`,
  );
  return 0;
}

if (isMainThread && import.meta.main) cli(() => checkLinks(process.argv[2]));
