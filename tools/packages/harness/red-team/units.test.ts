/** The pieces a red-team review is checked with, without a process. */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Defect } from "../../../../plugin/shared/errors.ts";
import { renderBrief } from "../../../../packages/harness/src/skills/red-team/lib/brief.ts";
import {
  detectKind,
  kindOption,
  normalise,
  slugFor,
  titleOf,
} from "../../../../packages/harness/src/skills/red-team/lib/document.ts";
import {
  checkFindings,
  extractJson,
} from "../../../../packages/harness/src/skills/red-team/lib/findings.ts";
import {
  loadPersonas,
  parsePersonas,
  personasFor,
} from "../../../../packages/harness/src/skills/red-team/lib/personas.ts";
import { cell } from "../../../../packages/harness/src/skills/red-team/lib/report.ts";

const fixture = (name: string) =>
  readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
const PRD = fixture("prd.md");
const ARCHITECTURE = fixture("architecture.md");
const withoutFrontmatter = (text: string) =>
  text.replace(/^---\n[\s\S]*?\n---\n/, "");

describe("the document's kind", () => {
  test("comes from frontmatter type: first", () => {
    expect(detectKind(PRD)).toEqual({
      kind: "requirements",
      from: "frontmatter type: prd",
    });
    expect(detectKind(ARCHITECTURE)?.kind).toBe("architecture");
  });

  test("falls back to M6's template headings", () => {
    const detected = detectKind(withoutFrontmatter(PRD));
    expect(detected?.kind).toBe("requirements");
    expect(detected?.from).toContain("success metrics");
    expect(detectKind(withoutFrontmatter(ARCHITECTURE))?.kind).toBe(
      "architecture",
    );
  });

  test("a type: no kind matches is read from the headings", () => {
    const text = PRD.replace("type: prd", "type: spec");
    expect(detectKind(text)?.from).toStartWith("headings:");
  });

  test("is unknown with too few headings, or a heading inside a fence", () => {
    expect(detectKind("# Notes\n\n## Requirements\n\nSome.\n")).toBeUndefined();
    expect(
      detectKind("```\n## Problem statement\n## Success metrics\n```\n"),
    ).toBeUndefined();
  });

  test("--kind accepts prd for requirements and refuses others", () => {
    expect(kindOption("prd")).toBe("requirements");
    expect(kindOption("Architecture")).toBe("architecture");
    expect(kindOption("design")).toBeUndefined();
  });

  test("the title and the folder name come from the document", () => {
    expect(titleOf(PRD, "x")).toBe("Shared lists — product requirements");
    expect(titleOf(withoutFrontmatter(PRD), "x")).toBe(
      "Product requirements: Shared lists",
    );
    expect(slugFor("/repo/docs/PRD/Shared Lists.md", "/repo")).toMatch(
      /^docs-prd-shared-lists-[0-9a-f]{8}$/,
    );
    expect(slugFor("/elsewhere/a.md", "/repo")).toMatch(/^a-[0-9a-f]{8}$/);
  });

  test("paths that read alike do not share a name", () => {
    const names = ["a-b.md", "a/b.md", "a_b.md", "A-B.md", "a-b.markdown"].map(
      (path) => slugFor(`/repo/docs/${path}`, "/repo"),
    );
    expect(new Set(names).size).toBe(names.length);
    const apart = [
      slugFor("/a/prd.md", "/repo"),
      slugFor("/b/prd.md", "/repo"),
      slugFor("/repo/..archive/prd.md", "/repo"),
      slugFor("/repo/prd.md", "/repo"),
    ];
    expect(new Set(apart).size).toBe(apart.length);
  });

  test("inherited object properties are not kinds", () => {
    for (const word of ["constructor", "__proto__", "toString"])
      expect(kindOption(word)).toBeUndefined();
    expect(
      detectKind("---\ntype: __proto__\n---\n\n# Notes\n"),
    ).toBeUndefined();
  });

  test("a fence closes only on its own marker, at least as long", () => {
    const note = [
      "# Notes",
      "",
      "````md",
      "```text",
      "## Problem statement",
      "## Success metrics",
      "```",
      "````",
      "",
    ].join("\n");
    expect(detectKind(note)).toBeUndefined();
    expect(titleOf("~~~\n# Hidden\n~~~\n# Shown\n", "x")).toBe("Shown");
  });

  test("a quotation keeps the characters inside words and loses the emphasis marks", () => {
    expect(normalise("Allow user_id access")).toBe("Allow user_id access");
    expect(normalise("a*b and a * b")).toBe("a*b and a * b");
    expect(normalise("**bold** and _italic_ and `code`")).toBe(
      "bold and italic and code",
    );
    expect(normalise("Allow user_id access")).not.toBe(
      normalise("Allow userid access"),
    );
  });
});

describe("the personas", () => {
  const personas = loadPersonas();

  test("are the eight the kickoff names, engineering personas first", () => {
    expect(personas.map((p) => [p.id, p.name])).toEqual([
      ["critical-cto", "Critical chief technology officer"],
      ["security-auditor", "Security auditor"],
      ["performance-engineer", "Performance engineer"],
      ["cost-optimizer", "Cost optimizer"],
      ["plain-reader", "Plain-language reader"],
      ["scope-cutter", "Scope cutter"],
      ["acceptance-tester", "Acceptance tester"],
      ["day-walker", "Day-in-the-life walker"],
    ]);
  });

  test("a requirements document gets all eight, an architecture document the four engineering ones", () => {
    expect(personasFor("requirements", personas)).toHaveLength(8);
    expect(personasFor("architecture", personas).map((p) => p.id)).toEqual([
      "critical-cto",
      "security-auditor",
      "performance-engineer",
      "cost-optimizer",
    ]);
  });

  test("each says what it looks for and what a finding from it carries", () => {
    for (const persona of personas) {
      expect(persona.section, persona.id).toContain("**Look for:**");
      expect(persona.section, persona.id).toContain("**A finding carries:**");
    }
  });

  test("a malformed personas file is a defect", () => {
    const one = "## A (`a`)\n\n**Reads:** requirements\n";
    expect(() => parsePersonas(one + one)).toThrow(Defect);
    expect(() => parsePersonas("## A (`a`)\n\n**Reads:** code\n")).toThrow(
      Defect,
    );
    expect(() => parsePersonas("## A (`a`)\n\nNo reads line.\n")).toThrow(
      Defect,
    );
  });
});

describe("a persona's findings", () => {
  const finding = (extra: Record<string, unknown> = {}) => ({
    severity: "major",
    passage: "The list feels instant.",
    risk: "Nobody can tell whether it is met.",
    question: "How fast is instant, measured where?",
    ...extra,
  });
  const check = (value: unknown) =>
    checkFindings(value, "acceptance-tester", PRD, "subagent");
  const valid = {
    persona: "acceptance-tester",
    verdict: "revise",
    summary: "The outcomes cannot be tested as written.",
    findings: [finding()],
  };

  test("are read from the whole reply or its last json fence", () => {
    expect(extractJson(JSON.stringify(valid))).toEqual(valid);
    const reply = `Notes.\n\`\`\`json\n{"a": 1}\n\`\`\`\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\`\n`;
    expect(extractJson(reply)).toEqual(valid);
    expect(extractJson("no object here")).toBeUndefined();
  });

  test("a valid set is kept, stamped with how the persona ran", () => {
    const { findings, problems } = check(valid);
    expect(problems).toEqual([]);
    expect(findings?.context).toBe("subagent");
    expect(findings?.findings).toHaveLength(1);
  });

  test("a passage matches across line breaks, emphasis and list marks", () => {
    const wrapped = finding({
      passage:
        "Priority: must have - User story: As a household member, I want to invite others to my list so that we shop from one list.",
    });
    const heading = finding({ passage: "## Success metrics" });
    expect(check({ ...valid, findings: [wrapped, heading] }).problems).toEqual(
      [],
    );
  });

  test("a passage not in the document is refused", () => {
    const { problems } = check({
      ...valid,
      findings: [finding({ passage: "The list loads in 100 ms." })],
    });
    expect(problems.join("\n")).toContain(
      "finding 1: the passage is not in the document as quoted",
    );
  });

  test("each field is checked, and the verdict against the findings", () => {
    const { problems } = check({
      persona: "scope-cutter",
      verdict: "ready",
      findings: [
        finding({ severity: "blocking", question: "Fix it." }),
        { severity: "urgent" },
      ],
    });
    expect(problems).toEqual(
      expect.arrayContaining([
        "persona is scope-cutter, expected acceptance-tester",
        "summary is missing",
        'finding 1: question must be a question, ending in "?"',
        "finding 2: severity must be one of blocking, major, minor",
        "finding 2: passage is missing",
      ]),
    );
    expect(
      check({
        ...valid,
        verdict: "ready",
        findings: [finding({ severity: "blocking" })],
      }).problems,
    ).toEqual([
      "verdict ready contradicts a blocking finding: a blocking finding means revise or rethink",
    ]);
    expect(check({ ...valid, findings: [] }).problems).toEqual([
      "verdict revise names nothing to answer: add the findings",
    ]);
  });
});

describe("a report table cell", () => {
  test("escapes backslashes before pipes, so neither closes the cell", () => {
    expect(cell("a|b")).toBe("a\\|b");
    expect(cell("a\\|b")).toBe("a\\\\\\|b");
    expect(cell("ends\\")).toBe("ends\\\\");
  });

  test("folds whitespace onto one line", () => {
    expect(cell("one\n  two")).toBe("one two");
  });
});

describe("renderBrief prefix stability", () => {
  test("shared rules, sources, and reporting rubric precede per-persona sections", () => {
    const personas = loadPersonas();
    const p1 = personas[0];
    const p2 = personas[1];
    if (!p1 || !p2) throw new Error("expected at least two personas");
    const plan = {
      kind: "architecture" as const,
      kindFrom: "frontmatter",
      document: "/repo/docs/arch.md",
      display: "docs/arch.md",
      companion: "/repo/docs/prd.md",
      title: "Architecture",
      sha256: "0".repeat(64),
      date: "2026-01-01",
      directory: "/repo/.context/red-team/arch",
      report: "/repo/.context/red-team/arch/report.md",
      personas: [],
    };
    const b1 = renderBrief(plan, p1, {
      id: p1.id,
      name: p1.name,
      brief: "/repo/.context/red-team/arch/brief-1.md",
      output: "/repo/.context/red-team/arch/findings-1.json",
      reply: "/repo/.context/red-team/arch/reply-1.txt",
      findings: "/repo/.context/red-team/arch/checked-1.json",
      feedback: "/repo/.context/red-team/arch/feedback-1.txt",
    });
    const b2 = renderBrief(plan, p2, {
      id: p2.id,
      name: p2.name,
      brief: "/repo/.context/red-team/arch/brief-2.md",
      output: "/repo/.context/red-team/arch/findings-2.json",
      reply: "/repo/.context/red-team/arch/reply-2.txt",
      findings: "/repo/.context/red-team/arch/checked-2.json",
      feedback: "/repo/.context/red-team/arch/feedback-2.txt",
    });
    const split1 = b1.indexOf("## Your point of view:");
    const split2 = b2.indexOf("## Your point of view:");
    expect(split1).toBeGreaterThan(0);
    expect(split1).toBe(split2);
    expect(b1.slice(0, split1)).toBe(b2.slice(0, split2));
    expect(b1.slice(0, split1)).toContain("## What to read");
    expect(b1.slice(0, split1)).toContain("## How to report");
    expect(b1.slice(split1)).toContain(`## Your point of view: ${p1.name}`);
    expect(b2.slice(split2)).toContain(`## Your point of view: ${p2.name}`);
  });
});
