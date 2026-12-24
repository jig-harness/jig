import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { anchorFor, entriesFor, parseGlossary } from "./glossary.ts";
import { REPO_URL, resolveHref, siteRoute } from "./routes.ts";
import { headingId } from "./source.ts";

const repoRoot = join(import.meta.dir, "../../..");

describe("siteRoute", () => {
  test("places the documents the site has a page for", () => {
    expect(siteRoute("GLOSSARY.md")).toBe("/glossary/");
    expect(siteRoute("FEATURES.md")).toBe("/features/");
    expect(siteRoute("modules/M2-generated-artifact-freshness/")).toBe(
      "/modules/M2/",
    );
    expect(siteRoute("modules/M12-parallel-agent-ergonomics/README.md")).toBe(
      "/modules/M12/",
    );
    expect(siteRoute("modules/M7-pr-lifecycle-review/mappings.md")).toBe(
      "/modules/M7/mappings/",
    );
    expect(siteRoute("principles/04-enforcement-ladder.md")).toBe(
      "/principles/4/",
    );
    expect(siteRoute("plugin/skills/drive-pr/README.md")).toBe(
      "/skills/drive-pr/",
    );
    expect(siteRoute("plugin/skills/decide/SKILL.md")).toBe("/skills/decide/");
    expect(siteRoute("plugin/agents/review-arbiter.md")).toBe(
      "/skills/review-arbiter/",
    );
    expect(siteRoute("adoption/greenfield.md")).toBe("/adopt/greenfield/");
    expect(siteRoute("plugin")).toBe("/adopt/plugin/");
    expect(siteRoute("adoption/brownfield.md")).toBe("/adopt/existing/");
    const withReadme = (path: string) =>
      path === "plugin/skills/drive-pr/README.md";
    expect(siteRoute("plugin/skills/drive-pr/SKILL.md", withReadme)).toBe(
      "/skills/drive-pr/skill/",
    );
    expect(siteRoute("plugin/skills/decide/SKILL.md", withReadme)).toBe(
      "/skills/decide/",
    );
  });

  test("leaves everything else to the repository", () => {
    expect(
      siteRoute("modules/M2-generated-artifact-freshness/templates/x.md"),
    ).toBeNull();
    expect(siteRoute("scripts/gates.ts")).toBeNull();
  });
});

describe("resolveHref", () => {
  test("resolves a relative link from the linking document", () => {
    expect(
      resolveHref(
        "../M1-gates-enforcement-ladder/",
        "modules/M2-generated-artifact-freshness/README.md",
      ),
    ).toBe("/modules/M1/");
    expect(
      resolveHref("../../GLOSSARY.md#drift", "modules/M2-x/README.md"),
    ).toBe("/glossary/#drift");
  });

  test("sends a file without a page to GitHub, keeping its anchor", () => {
    expect(
      resolveHref("reference/triad/check.ts", "modules/M2-x/README.md"),
    ).toBe(`${REPO_URL}/blob/main/modules/M2-x/reference/triad/check.ts`);
    expect(resolveHref("templates/", "modules/M6-x/README.md")).toBe(
      `${REPO_URL}/tree/main/modules/M6-x/templates`,
    );
  });

  test("opens a file without an extension as a blob, not a tree", () => {
    const isFile = (p: string) => p === "LICENSE";
    expect(resolveHref("LICENSE", "README.md", { isFile })).toBe(
      `${REPO_URL}/blob/main/LICENSE`,
    );
    expect(resolveHref("templates", "README.md", { isFile })).toBe(
      `${REPO_URL}/tree/main/templates`,
    );
  });

  test("maps the repository's own absolute links back onto the site", () => {
    expect(
      resolveHref(
        `${REPO_URL}/blob/main/GLOSSARY.md`,
        "plugin/skills/drive-pr/README.md",
        { glossaryAnchor: () => "pr" },
      ),
    ).toBe("/glossary/#pr");
  });

  test("leaves external links alone", () => {
    expect(resolveHref("https://bun.sh", "README.md")).toBe("https://bun.sh");
    expect(resolveHref("//cdn.example/file.svg", "README.md")).toBe(
      "//cdn.example/file.svg",
    );
    expect(resolveHref("../../outside.md", "README.md")).toBe(
      "../../outside.md",
    );
  });

  test("points every section of the plugin README at the plugin guide", () => {
    expect(resolveHref("#install-the-plugin", "plugin/README.md")).toBe(
      "/adopt/plugin/#install-the-plugin",
    );
    expect(
      resolveHref(
        "../plugin/README.md#set-up-from-an-agent-session",
        "docs/x.md",
      ),
    ).toBe("/adopt/plugin/#set-up-from-an-agent-session");
    expect(resolveHref("../plugin/README.md#where-it-works", "docs/x.md")).toBe(
      "/adopt/plugin/#where-it-works",
    );
  });

  test("points an anchor alone at its document's page", () => {
    expect(resolveHref("#codex-notes", "plugin/README.md")).toBe(
      "/adopt/plugin/#codex-notes",
    );
    expect(
      resolveHref("#gitlab-ci", "modules/M8-learning-loop/mappings.md"),
    ).toBe("/modules/M8/mappings/#gitlab-ci");
    expect(resolveHref("#build-order", "design/website.md")).toBe(
      "#build-order",
    );
  });

  test("translates anchors a designed page renames", () => {
    expect(resolveHref("ROADMAP.md", "README.md")).toBe("/whats-new/#roadmap");
    expect(resolveHref("ROADMAP.md#later", "README.md")).toBe(
      "/whats-new/#rm-later",
    );
    expect(
      resolveHref(
        "../ROADMAP.md#10-values-the-skills-still-assume",
        "plugin/README.md",
      ),
    ).toBe("/whats-new/#rm-item-10");
    expect(resolveHref("#the-loop-that-sharpens-it", "FACTORY.md")).toBe(
      "/docs/how-it-works/#the-loop-that-sharpens-it",
    );
    expect(resolveHref("#what-stays-with-a-person", "FACTORY.md")).toBe(
      "/docs/how-it-works/#what-stays-with-a-person",
    );
    expect(resolveHref("#with-nobody-at-the-keyboard", "FACTORY.md")).toBe(
      "/docs/how-it-works/#with-a-hub",
    );
    expect(resolveHref("FACTORY.md#the-line", "README.md")).toBe(
      "/docs/how-it-works/#the-line",
    );
    // A link written against a heading FACTORY.md had before still lands.
    expect(
      resolveHref("FACTORY.md#execution-the-work-item-line", "README.md"),
    ).toBe("/docs/how-it-works/#the-line");
  });
});

test("a link to any heading FACTORY.md had lands on one it has", () => {
  const document = readFileSync(join(repoRoot, "FACTORY.md"), "utf8");
  const headings = [...document.matchAll(/^#{2,3} (.+)$/gm)].map((m) =>
    headingId(m[1] ?? ""),
  );
  const former = [
    "with-nobody-at-the-keyboard",
    "the-outcome-log-and-its-dashboard",
    "contended-areas-one-at-a-time",
    "a-factory-of-agents-runs-on-scaffolding",
    "two-levels-and-a-loop-around-them",
    "design-and-planning-the-feature-pipeline",
    "execution-the-work-item-line",
    "the-learning-loop-wraps-both",
    "what-jig-leaves-to-the-platform",
  ];
  expect(headings.length).toBeGreaterThan(8);
  for (const anchor of [...headings, ...former]) {
    const [page, id] = resolveHref(`FACTORY.md#${anchor}`, "README.md").split(
      "#",
    );
    expect({ anchor, page }).toEqual({ anchor, page: "/docs/how-it-works/" });
    expect(headings, anchor).toContain(id ?? "");
  }
});

describe("glossary", () => {
  const entries = parseGlossary(
    readFileSync(join(repoRoot, "GLOSSARY.md"), "utf8"),
  );

  test("reads every entry with a unique anchor", () => {
    expect(entries.length).toBeGreaterThan(100);
    expect(new Set(entries.map((e) => e.anchor)).size).toBe(entries.length);
    expect(entries.find((e) => e.term.startsWith("SSoT"))?.anchor).toBe("ssot");
  });

  test("names an entry by its term's text, without code-span backticks", () => {
    const [entry] = parseGlossary(
      "## Tooling\n\n- **Shared code (`plugin/shared/`)** — the shared code.\n",
    );
    expect(entry?.term).toBe("Shared code (plugin/shared/)");
    expect(entry?.anchor).toBe("shared-code");
  });

  test("reads a qualifier after the bold term as part of the term, not of the entry before", () => {
    const [first, second] = parseGlossary(
      "## Tracker\n\n- **Facet** — a label that refines another.\n- **Facet store** (store) — where a tracker keeps\n  one value.\n",
    );
    expect(first?.definition).toBe("a label that refines another.");
    expect(second?.term).toBe("Facet store (store)");
    expect(second?.anchor).toBe("facet-store");
    expect(second?.definition).toBe("where a tracker keeps one value.");
    expect(second?.names).toEqual(["facet store"]);
  });

  test("honors an explicit <a id> anchor before or inside a glossary bullet", () => {
    const parsed = parseGlossary(
      [
        "## Routing",
        "",
        '<a id="explicit-before"></a>',
        "",
        "- **Preceding anchor** — separated by a blank line.",
        '<a id="explicit-tight"></a>',
        "- **Tight anchor** — on the immediately preceding line.",
        '- <a id="explicit-inline"></a>**Inline anchor** — inside the list item',
        "  with a continuation line.",
        "",
      ].join("\n"),
    );
    expect(parsed.map((e) => ({ term: e.term, anchor: e.anchor }))).toEqual([
      { term: "Preceding anchor", anchor: "explicit-before" },
      { term: "Tight anchor", anchor: "explicit-tight" },
      { term: "Inline anchor", anchor: "explicit-inline" },
    ]);
    expect(parsed[2]?.definition).toBe(
      "inside the list item with a continuation line.",
    );
    expect(entries.find((e) => e.anchor === "model-tier")?.term).toBe(
      "Model tier",
    );
  });

  test("finds the entry a link text names", () => {
    expect(anchorFor(entries, "SSoT")).toBe("ssot");
    expect(anchorFor(entries, "single source of truth")).toBe("ssot");
    expect(anchorFor(entries, "invariants")).toBe("invariant");
    expect(anchorFor(entries, "a phrase no entry names")).toBeNull();
  });

  test("keeps the generic word finding unclaimed and Reflection store free of an italic findings link", () => {
    const finding = entries.find((e) => e.anchor === "finding");
    expect(finding?.term).toBe("Procedures pilot finding");
    expect(entriesFor(entries, "finding").exact).toBe(false);
    expect(entriesFor(entries, "findings").exact).toBe(false);
    expect(anchorFor(entries, "procedures pilot finding")).toBe("finding");
    const reflectionStore = entries.find(
      (e) => e.anchor === "reflection-store",
    );
    expect(reflectionStore?.definition).toContain(
      "an append-only log of findings",
    );
    expect(reflectionStore?.definition).not.toContain("*findings*");
  });
});
