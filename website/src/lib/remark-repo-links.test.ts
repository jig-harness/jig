import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import { PAGE_NAMES, remarkRepoLinks } from "./remark-repo-links.ts";
import { FIXED } from "./routes.ts";

const repoRoot = join(import.meta.dir, "../../..");

test("a reference-style link to the glossary is a term, resolved by its own text", () => {
  const tree = fromMarkdown(
    "[Drift][g] and [Refocus][g].\n\n[g]: GLOSSARY.md\n",
  );
  remarkRepoLinks({ root: repoRoot })()(tree as never, {
    path: join(repoRoot, "README.md"),
  });
  const links: { url?: string; data?: unknown }[] = [];
  const visit = (n: { type: string; children?: unknown[] }) => {
    if (n.type === "link") links.push(n as never);
    for (const c of n.children ?? []) visit(c as never);
  };
  visit(tree as never);
  expect(links.map((l) => l.url)).toEqual([
    "/glossary/#drift",
    "/glossary/#refocus",
  ]);
  expect(links[0]?.data).toEqual({
    hProperties: { className: ["term"], "data-term": "drift" },
  });
});

test("every fixed page has the name a link to it by file name reads as", () => {
  const unnamed = Object.values(FIXED).filter((route) => !PAGE_NAMES[route]);
  expect(unnamed).toEqual([]);
  const tree = fromMarkdown("[FEATURES.md](../FEATURES.md)\n");
  remarkRepoLinks({ root: repoRoot })()(tree as never, {
    path: join(repoRoot, "changes/x.md"),
  });
  const para = (tree as { children: { children: unknown[] }[] }).children[0];
  expect(para?.children[0]).toMatchObject({
    type: "link",
    url: "/features/",
    children: [{ type: "text", value: "What Jig includes" }],
  });
});

test("a link to a module opens what it solves; a bare id reads as an id", () => {
  const tree = fromMarkdown(
    "[M7](modules/M7-pr-lifecycle-review/README.md), [the review loop](modules/M7-pr-lifecycle-review/README.md) and [M9](modules/M9-tasks-memory/README.md#work-item-rules).\n",
  );
  remarkRepoLinks({ root: repoRoot })()(tree as never, {
    path: join(repoRoot, "README.md"),
  });
  const para = (
    tree as {
      children: {
        children: {
          url?: string;
          data?: { hProperties: Record<string, unknown> };
        }[];
      }[];
    }
  ).children[0];
  const [bare, , named, , fragment] = para?.children ?? [];
  const m7 = {
    "data-tip-head": "M7 · PR lifecycle & review",
    "data-tip-kind": "Practice module",
    "data-tip-body": expect.stringMatching(
      /^Two things go wrong without a codified review process\./,
    ),
    "data-tip-more": "Open the module →",
  };
  expect(bare?.data?.hProperties).toEqual({
    className: ["module-ref"],
    ...m7,
  });
  expect(named?.data?.hProperties).toEqual({
    className: ["module-link"],
    ...m7,
  });
  expect(fragment?.url).toBe("/modules/M9/#work-item-rules");
  expect(fragment?.data?.hProperties).toMatchObject({
    className: ["module-ref"],
    "data-tip-head": expect.stringMatching(/^M9 · /),
  });
});

test("glossary list items keep their entry id even with a leading inline <a id>", () => {
  const tree = fromMarkdown(
    '- <a id="model-tier"></a>**Model tier** — a cost class.\n',
  );
  remarkRepoLinks({ root: repoRoot })()(tree as never, {
    path: join(repoRoot, "GLOSSARY.md"),
  });
  const list = (tree as { children: { children: { data?: unknown }[] }[] })
    .children[0];
  expect(list?.children[0]?.data).toEqual({
    hProperties: { id: "model-tier" },
  });
});

test("a bare glossary link whose text names several entries fails, naming the page and the entries", () => {
  const glossary = [
    "## Terms",
    "",
    "- **Provider account** — an account that pays for model use.",
    "- **Workspace provider** — what opens a workspace.",
    "- **Drift** — a copy that no longer matches.",
    "- **Slot** — one place for a run.",
    "- **Slot** — the same name again.",
    "- **Providers registry** — where providers are listed.",
    "- **Gate** — a check.",
    "- **Quality gate** — a check on quality.",
    "- **Review gate** — a check on a review.",
    "",
  ].join("\n");
  const root = mkdtempSync(join(tmpdir(), "glossary-ambiguity-"));
  try {
    writeFileSync(join(root, "GLOSSARY.md"), glossary);
    const run = (markdown: string) => {
      const tree = fromMarkdown(markdown);
      remarkRepoLinks({ root })()(tree as never, {
        path: join(root, "FEATURES.md"),
      });
      return tree;
    };
    expect(() => run("Opens through a [provider](GLOSSARY.md).\n")).toThrow(
      'FEATURES.md: the glossary link "provider" names 2 entries (provider-account, workspace-provider); name one, as GLOSSARY.md#<anchor> or by the entry\'s name without its qualifier',
    );
    expect(() => run("Lists [providers](GLOSSARY.md).\n")).toThrow(
      "names 3 entries (providers-registry, provider-account, workspace-provider)",
    );
    expect(() => run("A [constructor](GLOSSARY.md).\n")).not.toThrow();
    const named = run(
      "A [provider](GLOSSARY.md#workspace-provider), a [workspace provider](GLOSSARY.md), [drift](GLOSSARY.md), a [slot](GLOSSARY.md), an [account](GLOSSARY.md) and a [gate](GLOSSARY.md).\n",
    ) as { children: { children: { url?: string }[] }[] };
    expect(
      named.children[0]?.children
        .filter((c) => c.url !== undefined)
        .map((c) => c.url),
    ).toEqual([
      "/glossary/#workspace-provider",
      "/glossary/#workspace-provider",
      "/glossary/#drift",
      "/glossary/#slot",
      "/glossary/#provider-account",
      "/glossary/#gate",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
