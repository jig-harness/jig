import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markdownBlocks } from "../lib/files.ts";
import {
  checkSkillRuntimeForms,
  formFindings,
  skillDirPathsIn,
  visibleSkillDirPaths,
  withoutFrontmatter,
} from "./check-skill-runtime-forms.ts";

const DIR = "$" + "{CLAUDE_SKILL_DIR}";
const run = DIR + "/scripts/run.ts";
const explained = `${DIR} in the commands below stands for the absolute path of the directory containing this \`SKILL.md\`. Claude Code fills it in. In any other harness, replace it with that path yourself before running a command.`;
const rules = (source: string, file = "plugin/skills/x/SKILL.md") =>
  formFindings(
    file,
    source,
    /^plugin\/skills\/[^/]+\/SKILL\.md$/.test(file),
  ).map((finding) => finding.rule);

test("a skill that uses the skill-directory variable with no harness-neutral form fails", () => {
  expect(rules(`Run:\n\n\`\`\`bash\nbun "${run}"\n\`\`\`\n`)).toEqual([
    "skill-dir-form",
  ]);
  expect(rules(`${DIR} is where the skill lives.\n\nbun "${run}"\n`)).toEqual([
    "skill-dir-form",
  ]);
});

test("the variable passes with the paragraph that says another harness fills it in by hand", () => {
  expect(rules(`${explained}\n\nbun "${run}"\n`)).toEqual([]);
  expect(rules("No commands here.\n")).toEqual([]);
});

test("a reference page defines <skill-dir> instead, and its own variable use must say so", () => {
  const page = "plugin/skills/x/references/y.md";
  expect(
    rules(
      `\`<skill-dir>\` is the directory of the \`x\` skill (\`${DIR}\` in \`SKILL.md\`).\n`,
      page,
    ),
  ).toEqual([]);
  expect(rules(`bun "${run}"\n`, page)).toEqual(["skill-dir-form"]);
  // A SKILL.md gets no such allowance: it must say what another harness does.
  expect(
    rules(
      `\`<skill-dir>\` is the directory of the \`x\` skill (\`${DIR}\` in \`SKILL.md\`).\n`,
    ),
  ).toEqual(["skill-dir-form"]);
});

test("the plugin root variable is held to the same form", () => {
  expect(rules("Hooks use CLAUDE_PLUGIN_ROOT.\n")).toEqual(["skill-dir-form"]);
});

test("a paragraph that names the structured question needs the numbered fallback and its default", () => {
  expect(rules("Ask with `AskUserQuestion`.\n")).toEqual(["question-form"]);
  expect(rules("Ask with `AskUserQuestion`, or in plain text.\n")).toEqual([
    "question-form",
  ]);
  expect(
    rules(
      "Ask with `AskUserQuestion`, or a plain-text numbered question with the recommended option first, marked as the default.\n",
    ),
  ).toEqual([]);
  // The frontmatter grants the tool; it is not a form.
  expect(
    rules("---\nname: x\nallowed-tools: AskUserQuestion\n---\n\nBody.\n"),
  ).toEqual([]);
  // List items are paragraphs of their own.
  expect(
    rules(
      "- Ask with `AskUserQuestion`.\n- A plain-text numbered question with a default.\n",
    ),
  ).toEqual(["question-form"]);
});

test("handing a finding to the review arbiter needs the calling-session fallback", () => {
  const hand = "Hand the finding to `jig:review-arbiter`.\n";
  expect(rules(hand)).toEqual(["subagent-form"]);
  expect(rules("A `jig:review-arbiter` escalation is parked.\n")).toEqual([]);
  expect(
    rules(
      `${hand}\nWith no subagents, the calling session rules with the same rubric.\n`,
    ),
  ).toEqual([]);
});

test("a path under the variable must exist once the directory is filled in", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-forms-"));
  try {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "run.ts"), "");
    const source = `${explained}\n\nbun "${DIR}/scripts/run.ts"\n\nbun "${DIR}/scripts/gone.ts"\n`;
    expect(
      formFindings("plugin/skills/x/SKILL.md", source, true, dir).map(
        (finding) => finding.problem,
      ),
    ).toEqual([expect.stringContaining("/scripts/gone.ts does not exist")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the shipped plugin's skills name a fallback for the skill-directory, question and review-arbiter forms", () => {
  expect(checkSkillRuntimeForms(".")).toBe(0);
});

test("the patterns are strict about what counts as the named fallback", () => {
  // A default that is only mentioned, or "another tool", is no fallback.
  expect(
    rules(
      "Ask with `AskUserQuestion` or a plain-text numbered question; never pick a default.\n",
    ),
  ).toEqual(["question-form"]);
  expect(
    rules(
      `${DIR} is the directory. In another tool, replace it.\n\nbun "${run}"\n`,
    ),
  ).toEqual(["skill-dir-form"]);
  // A page that only says the arbiter is given nothing is no hand-over.
  expect(rules("The `jig:review-arbiter` is given no tools.\n")).toEqual([]);
});

test("a fenced block is one block and never joins the text beside it", () => {
  const fence = (body: string[]) => ["```text", ...body, "```"].join("\n");
  const named = fence(["Ask with `AskUserQuestion`."]);
  const fallback = "A plain-text numbered question, marked as the default.";
  // The fallback beside the fence is not in the fence's block.
  expect(rules(`${named}\n${fallback}\n`)).toEqual(["question-form"]);
  expect(rules(`${fallback}\n${named}\n`)).toEqual(["question-form"]);
  // A blank line inside the fence does not split what the fence holds.
  expect(
    rules(fence(["Ask with `AskUserQuestion`.", "", `- ${fallback}`])),
  ).toEqual([]);
});

test("a sentence's closing period is not part of the path it ends", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-forms-"));
  try {
    mkdirSync(join(dir, "scripts"));
    const source = `${explained}\n\nThe scripts live under ${DIR}/scripts.\n`;
    expect(formFindings("plugin/skills/x/SKILL.md", source, true, dir)).toEqual(
      [],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each variable needs its own explanation, and + and 1) items are separate blocks", () => {
  const root = "$" + "{CLAUDE_PLUGIN_ROOT}";
  expect(rules(`${explained}\n\nbun "${root}/x.ts"\n`)).toEqual([
    "skill-dir-form",
  ]);
  const q = "AskUserQuestion";
  const fallback =
    "a plain-text numbered question, the recommended option marked as the default";
  for (const marker of ["+", "1)"])
    expect(rules(`${marker} Use ${q}.\n${marker} Also ${fallback}.\n`)).toEqual(
      ["question-form"],
    );
  expect(
    rules("Delegate contested findings to `jig:review-arbiter`.\n"),
  ).toEqual(["subagent-form"]);
});

test("block boundaries follow Markdown: quotes, indented fences, comments, tables, ordered items", () => {
  const q = "AskUserQuestion";
  const fallback = "a plain-text numbered question, marked as the default";
  // A quote-only `>` line separates two quoted paragraphs.
  expect(rules(`> Use ${q}.\n>\n> Also ${fallback}.\n`)).toEqual([
    "question-form",
  ]);
  // A fence marker indented four spaces is indented code, not a fence.
  expect(rules(`    \`\`\`\n\nUse ${q}.\n\nElsewhere, ${fallback}.\n`)).toEqual(
    ["question-form"],
  );
  // A fallback in an HTML comment is not visible.
  expect(rules(`Use ${q}. <!-- ${fallback} -->\n`)).toEqual(["question-form"]);
  // Table rows without a leading pipe are separate blocks.
  expect(rules(`a | b\n--|--\n${q} | x\n${fallback} | y\n`)).toEqual([
    "question-form",
  ]);
  // `2)` cannot interrupt a paragraph, so the fallback stays with it.
  expect(rules(`Use ${q}\n2) or ${fallback}.\n`)).toEqual([]);
});

test("asking the person after an arbiter ruling is no hand-over; delegating to its file is", () => {
  expect(
    rules(
      "After a `jig:review-arbiter` escalation, ask the person to decide.\n",
    ),
  ).toEqual([]);
  expect(
    rules(
      "Delegate it to the [Review Arbiter](../../agents/review-arbiter.md).\n",
    ),
  ).toEqual(["subagent-form"]);
});

test("a hand-over needs the arbiter as its recipient", () => {
  for (const text of [
    "Send contested threads to `jig:review-arbiter`.\n",
    "Request a ruling from `jig:review-arbiter`.\n",
  ])
    expect(rules(text)).toEqual(["subagent-form"]);
  for (const text of [
    "Ask the [maintainer](maintainers.md) about the `jig:review-arbiter` escalation.\n",
    "Give feedback on `review-arbiter.md` in the issue.\n",
  ])
    expect(rules(text)).toEqual([]);
});

test("the recipient is the exact agent, through links, and also after `go to`", () => {
  const real =
    "a thread the rubric does not decide goes to the [**Review Arbiter**](https://example.test/GLOSSARY.md) agent (`jig:review-arbiter`, shipped with the plugin; in Codex, see the [Codex notes](../../README.md#codex-notes)).\n";
  expect(rules(real)).toEqual(["subagent-form"]);
  for (const text of [
    "Contested findings go to `jig:review-arbiter`.\n",
    "Contested findings goes to `jig:review-arbiter`.\n",
    "Send the finding to the [arbiter](../x.md) agent `jig:review-arbiter`.\n",
    "Spawn a fresh `jig:review-arbiter` for the thread.\n",
    "Invoke the configured `jig:review-arbiter` agent.\n",
    "Hand the finding to the __jig:review-arbiter__ agent.\n",
    "Send the finding to the [Review Arbiter](../../GLOSSARY.md#review-arbiter) agent (`jig:review-arbiter`).\n",
  ])
    expect(rules(text)).toEqual(["subagent-form"]);
  for (const text of [
    "Contested findings goe to `jig:review-arbiter`.\n",
    "Ask the author about `jig:review-arbiter`'s earlier ruling.\n",
    "Ask the maintainer to review `review-arbiter.md`.\n",
    "Invoke `jig:review-arbiter-sandbox`.\n",
    "Invoke `archived-review-arbiter.md`.\n",
    "Invoke `review-arbiter.md.bak`.\n",
    "Send [the transcript](transcript.md) to `jig:review-arbiter`'s maintainer.\n",
  ])
    expect(rules(text)).toEqual([]);
});

test("a long run of asterisks before a missing agent fails fast", () => {
  const started = performance.now();
  expect(rules(`Send it to ${"*".repeat(60)}x\n`)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(1000);
});

test("an open comment stays opaque across a fence-like line", () => {
  const source = "<!--\n```\nbun a.ts\n```\n-->\nvisible\n";
  expect(withoutFrontmatter(source)).toBe(
    `    \n${" ".repeat(3)}\n${" ".repeat(8)}\n${" ".repeat(3)}\n${" ".repeat(3)}\nvisible\n`,
  );
});

test("a nested references/SKILL.md is a reference page, not an entry page", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-forms-role-"));
  try {
    const skill = join(root, "plugin", "skills", "x");
    mkdirSync(join(skill, "references"), { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), `${explained}\n`);
    writeFileSync(
      join(skill, "references", "SKILL.md"),
      `Write <skill-dir>, the directory of the skill; ${DIR} is only named here.\n`,
    );
    expect(checkSkillRuntimeForms(root)).toBe(0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTML comment delimiters inside a fence are literal text", () => {
  const fenced = "```sh\necho '<!--'\nbun a.ts\necho '-->'\nbun b.ts\n```\n";
  expect(withoutFrontmatter(fenced)).toBe(fenced);
  expect(withoutFrontmatter("a <!-- hidden --> b\n")).toBe(
    `a ${" ".repeat(15)} b\n`,
  );
});

test("a period before a closing quote belongs to the path", () => {
  expect(skillDirPathsIn(`run "${DIR}/scripts/run.ts." now`)).toEqual([
    "/scripts/run.ts.",
  ]);
  expect(skillDirPathsIn(`see ${DIR}/scripts/run.ts.`)).toEqual([
    "/scripts/run.ts",
  ]);
});

test("the gate entry point exits 1 on a violation and 2 with no pages", () => {
  const root = mkdtempSync(join(tmpdir(), "skill-forms-gate-"));
  try {
    const skill = join(root, "plugin", "skills", "x");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), `bun "${run}"\n`);
    expect(checkSkillRuntimeForms(root)).toBe(1);
    rmSync(join(skill, "SKILL.md"));
    writeFileSync(join(skill, "README.md"), "# x\n");
    expect(checkSkillRuntimeForms(root)).toBe(2);
    // Notes in a reference directory and a README at the skills root are no
    // skill entry page.
    mkdirSync(join(skill, "references"));
    writeFileSync(join(skill, "references", "notes.md"), "Plain prose.\n");
    writeFileSync(join(root, "plugin", "skills", "README.md"), "# skills\n");
    rmSync(join(skill, "README.md"));
    expect(checkSkillRuntimeForms(root)).toBe(2);
    // A `SKILL.md` nested under a reference directory is no entry page.
    writeFileSync(join(skill, "references", "SKILL.md"), "Plain prose.\n");
    expect(checkSkillRuntimeForms(root)).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const arbiter = (text: string) => rules(text, "plugin/skills/x/SKILL.md");

test("the recipient is recognised through links, emphasis and descriptive labels", () => {
  for (const text of [
    "Send the finding to the [Review Arbiter](../../GLOSSARY.md#review-arbiter) agent `jig:review-arbiter`.\n",
    "Hand it to [agent for contested reviews](../../agents/review-arbiter.md).\n",
    "Hand it to the [Review Arbiter](../how-to-review.md) **`jig:review-arbiter`**.\n",
  ])
    expect(arbiter(text)).toEqual(["subagent-form"]);
});

test("a clause that only mentions the arbiter hands nothing to it", () => {
  for (const text of [
    "Ask the maintainer whether `jig:review-arbiter` already ruled.\n",
    "Send the finding to the maintainer if `jig:review-arbiter` is unavailable.\n",
    "Invoke `jig:review-arbiter_sandbox`.\n",
    "Invoke `archived_review-arbiter.md`.\n",
    "Ask `review-arbiter.md`'s maintainer.\n",
  ])
    expect(arbiter(text)).toEqual([]);
});

test("a comment opener in inline code or after an escape hides nothing", () => {
  const instruction = "Ask with AskUserQuestion.\n";
  for (const opener of ["`<!--`", "\\<!--"])
    expect(
      arbiter(`Write ${opener} to start a comment. ${instruction}`),
    ).toEqual(["question-form"]);
});

test("a reference page named SKILL.md is judged as a reference", () => {
  const path = "plugin/skills/x/references/SKILL.md";
  const text = `Write <skill-dir>, the directory of the skill; ${DIR} is only named here.\n`;
  expect(formFindings(path, text, false).map((f) => f.rule)).toEqual([]);
  expect(formFindings(path, text, true).map((f) => f.rule)).toEqual([
    "skill-dir-form",
  ]);
});

test("a link names the agent only by the whole basename of its file", () => {
  for (const text of [
    "Hand it to [x](../archived-review-arbiter.md).\n",
    "Hand it to [x](../review-arbiter.md.bak).\n",
    "Hand it to the [Review Arbiter](../../agents/review-arbiter.md)'s maintainer.\n",
    "Hand it to the [Review Arbiter](../../agents/review-arbiter.md)\u2019s maintainer.\n",
    "Invoke `jig:review-*arbiter`.\n",
  ])
    expect(arbiter(text)).toEqual([]);
  expect(arbiter("Hand it to [x](../agents/review-arbiter.md#top).\n")).toEqual(
    ["subagent-form"],
  );
});

test("a path token or a descriptive recipient is a handoff", () => {
  for (const text of [
    "Give the finding to `../../agents/review-arbiter.md`.\n",
    "Send the finding to the read-only jig:review-arbiter.\n",
    "Ask the plugin\u2019s jig:review-arbiter to rule.\n",
  ])
    expect(arbiter(text)).toEqual(["subagent-form"]);
});

test("a code span of another length or on another line is read as CommonMark does", () => {
  const fallback = "plain-text numbered question, marked as the default";
  // A longer run is no closer: the comment is real and hides the fallback.
  expect(
    arbiter(`Use AskUserQuestion \`x <!-- ${fallback} --> \`\`\` z\n`),
  ).toEqual(["question-form"]);
  // Under CommonMark, block precedence separates a line-start comment block
  // from a paragraph with an unclosed tick; a non-line-start comment inside a
  // multiline code span stays literal text.
  expect(arbiter(`Use AskUserQuestion \`x\n<!-- ${fallback} \` end\n`)).toEqual(
    ["question-form"],
  );
  expect(
    arbiter(`Use AskUserQuestion \`x\nfoo <!-- ${fallback} \` end\n`),
  ).toEqual([]);
});

test("unmatched brackets, ticks and openers scan in linear time", () => {
  const started = performance.now();
  for (const unit of ["[", "[a](", "`` ` ", "<!-- "])
    arbiter(`Send it to ${unit.repeat(16000)}\n`);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("a comment lookup stops at the heading or bullet that ends the paragraph", () => {
  const q = "AskUserQuestion";
  const fallback = "a plain-text numbered question, marked as the default";
  for (const boundary of ["# Heading `", "- bullet `"])
    expect(rules(`Use ${q} \`x\n${boundary} <!-- ${fallback} -->\n`)).toEqual([
      "question-form",
    ]);
});

test("a link with nested brackets or parentheses is one link", () => {
  for (const text of [
    "Hand it to [agent for contested reviews](../(agents)/review-arbiter.md).\n",
    "Hand it to [the [contested] agent](../review-arbiter.md).\n",
  ])
    expect(rules(text)).toEqual(["subagent-form"]);
});

test("a code span's padding spaces are not part of its text", () => {
  expect(
    rules("Ask the maintainer to review ` jig:review-arbiter `'s ruling.\n"),
  ).toEqual([]);
  expect(rules("Invoke ` jig:review-arbiter `.\n")).toEqual(["subagent-form"]);
});

test("distinct unmatched tick lengths scan in linear time", () => {
  // Prose between the runs keeps each length's line distinct from a fence.
  const ticks = Array.from({ length: 400 }, (_, i) => "`".repeat(i + 1));
  for (const text of [
    `Send it to ${ticks.join(" ")}\n`,
    `Send it to ${ticks.map((run) => `word ${run} word`).join("\n")}\n`,
  ]) {
    const started = performance.now();
    arbiter(text);
    expect(performance.now() - started).toBeLessThan(2000);
  }
});

test("link grammar is read in its inline context, not by raw delimiters", () => {
  for (const text of [
    "Hand it to [agent `[`](../review-arbiter.md).\n",
    'Hand it to [agent](../review-arbiter.md "read this (first").\n',
    "Hand it to [agent](../review-arbiter.md 'read this (first').\n",
  ])
    expect(rules(text)).toEqual(["subagent-form"]);
  expect(
    rules(
      "Ask [maintainer [alternate](maintainers.md)](../review-arbiter.md) to look.\n",
    ),
  ).toEqual([]);
});

test("deeply nested link labels neither overflow the stack nor the clock", () => {
  const started = performance.now();
  const nested = `${"[".repeat(50000)}x${"](a.md)".repeat(50000)}`;
  expect(rules(`Send it to ${nested}\n`)).toEqual([]);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("comment masking follows paragraph boundaries and escaped ticks", () => {
  // An ordered item ends the paragraph a tick opened.
  expect(
    rules(
      "A stray ` tick.\n1. Use AskUserQuestion. <!-- plain-text numbered question, the recommended option first and marked as the default; stop and state the question --> and `.\n",
    ),
  ).toEqual(["question-form"]);
  // The second of two ticks after a backslash opens a span, so the `<!--`
  // inside it is literal text and the fallback after it stays visible.
  expect(
    rules(
      "Ask with `AskUserQuestion`, \\`` x <!-- y ` or a plain-text numbered question with the recommended option first, marked as the default.\n",
    ),
  ).toEqual([]);
});

test("fences inside quotes and list items are one block, and a fence does not leave its container", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  expect(rules(`> \`\`\`\n> Use ${q}.\n> ${fallback}\n> \`\`\`\n`)).toEqual([]);
  expect(rules(`> \`\`\`\n> Use ${q}.\n> \`\`\`\n\n${fallback}\n`)).toEqual([
    "question-form",
  ]);
  // A fence left open past the quote ends with it.
  expect(rules(`> \`\`\`\n> Use ${q}.\n${fallback}\n`)).toEqual([
    "question-form",
  ]);
  // Container-relative indentation: two spaces under a two-column item is a
  // list-nested fence, not top-level indented code.
  const nestedFence = `- item\n\n  \`\`\`\n  Use ${q}.\n  ${fallback}\n  \`\`\`\n`;
  expect(rules(nestedFence)).toEqual([]);
  expect(
    markdownBlocks(nestedFence).map(({ line, code, text }) => ({
      line,
      code,
      text,
    })),
  ).toEqual([
    { line: 1, code: false, text: "item" },
    { line: 3, code: true, text: `Use ${q}. ${fallback}` },
  ]);
  // Four spaces under a two-column item is still a fence inside the item.
  expect(
    rules(`- item\n\n    \`\`\`\n    Use ${q}.\n    ${fallback}\n    \`\`\`\n`),
  ).toEqual([]);
});

test("a quoted paragraph's lazy continuation stays in its block", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  expect(rules(`> Use ${q}.\n${fallback}\n`)).toEqual([]);
  expect(rules(`> Use ${q}.\n\n${fallback}\n`)).toEqual(["question-form"]);
  // Lazy continuation lines indented four spaces or shaped like setext stays in the quote.
  expect(rules(`> Use ${q}.\n    # ${fallback}\n`)).toEqual([]);
  expect(rules(`> Use ${q}.\n=\n${fallback}\n`)).toEqual([]);
  // A quoted table's delimiter row does not accept unquoted lazy continuations.
  expect(rules(`> a | b\n> --|--\nUse ${q}.\n${fallback}\n`)).toEqual([]);
});

test("a table ends at a block that starts after it, and cells must match the header", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  const header = "a | b\n--|--\n";
  for (const after of [
    `# ${fallback} | y\n`,
    `- ${fallback} | y\n`,
    `> ${fallback} | y\n`,
    `\`\`\`\n${fallback} | y\n\`\`\`\n`,
  ]) {
    expect(rules(`${header}Use ${q}. | x\n${after}`)).toEqual([
      "question-form",
    ]);
    const blocks = markdownBlocks(`${header}Use ${q}. | x\n${after}`);
    expect(blocks.map((b) => b.line)).toEqual([1, 3, 4]);
  }
  // A multiline construct after a table keeps its own block.
  expect(rules(`${header}c | d\n2) Use ${q}.\n   ${fallback}\n`)).toEqual([]);
  expect(rules(`${header}c | d\n> Use ${q}.\n> ${fallback}\n`)).toEqual([]);
  expect(
    rules(`${header}c | d\n\`\`\`\nUse ${q}.\n${fallback}\n\`\`\`\n`),
  ).toEqual([]);
  // Extra cells past the header width are dropped by GFM tables.
  expect(rules(`${header}Use ${q}. | x | ${fallback}\n`)).toEqual([
    "question-form",
  ]);
  // A delimiter row with another cell count does not start a table.
  expect(rules(`a | b | c\n--|--\nUse ${q}.\n${fallback}\n`)).toEqual([]);
});

test("a thematic break and an ordered item starting at one interrupt a paragraph", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  expect(rules(`Use ${q}.\n***\n${fallback}\n`)).toEqual(["question-form"]);
  expect(rules(`Use ${q}.\n01) ${fallback}\n`)).toEqual(["question-form"]);
});

test("HTML comments inside code spans and container fences stay literal text", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  expect(rules(`Use ${q}. \`<!-- ${fallback} -->\`\n`)).toEqual([]);
  expect(
    rules(
      `- item\n\n    \`\`\`\n\n    <!-- Use ${q}. -->\n    \`\`\`\n\n${fallback}\n`,
    ),
  ).toEqual(["question-form"]);
});

test("CommonMark block precedence handles empty items, spaced breaks, comments, HTML blocks, tabs, depth, CR, fences, and definitions", () => {
  const q = "AskUserQuestion";
  const fallback = "plain-text numbered question, marked as the default";
  // Empty list item followed by blank line and 4-space indented code (CommonMark example 280).
  expect(rules(`-\n\n    <!-- Use ${q}. -->\n`)).toEqual(["question-form"]);
  // Spaced thematic breaks take precedence over list opening (CommonMark example 60).
  for (const br of ["* * *", "- - -"])
    expect(rules(`${br}\n\n    <!-- Use ${q}. -->\n`)).toEqual([
      "question-form",
    ]);
  // Visible text after closing comment marker stays visible.
  expect(rules(`<!-- note --> Ask with ${q}.\n`)).toEqual(["question-form"]);
  expect(rules(`<!--\nnote\n--> Ask with ${q}.\n`)).toEqual(["question-form"]);
  // Other HTML blocks (e.g. <div>) interrupt paragraphs.
  expect(rules(`Ask with ${q}.\n<div>\n${fallback}\n</div>\n`)).toEqual([
    "question-form",
  ]);
  // Nested list items keep lazy continuation for the innermost paragraph.
  expect(rules(`- - Ask with ${q}.\n${fallback}\n`)).toEqual([]);
  // Tab stops follow CommonMark 4-column stops in lists and quotes.
  expect(rules(`-\t\`\`\`\n    Use ${q}.\n  ${fallback}\n`)).toEqual([
    "question-form",
  ]);
  expect(rules(`>\t    <!-- Use ${q}. -->\n`)).toEqual(["question-form"]);
  // Deep quote nesting preserves fenced code blocks instead of falling back to prose.
  const deepQuote = "> ".repeat(65);
  expect(
    rules(
      `${deepQuote}\`\`\`\n${deepQuote}<!-- Use ${q}. -->\n${deepQuote}\`\`\`\n`,
    ),
  ).toEqual(["question-form"]);
  // Lone CR line endings separate blocks and preserve line numbers.
  const crFindings = formFindings(
    "plugin/skills/x/SKILL.md",
    `intro\r\rUse ${q}.\r\r${fallback}\r`,
    true,
  );
  expect(crFindings.map((f) => ({ rule: f.rule, line: f.line }))).toEqual([
    { rule: "question-form", line: 3 },
  ]);
  // Fence info strings are excluded from scanned code body while keeping the opening line anchor.
  expect(rules(`\`\`\`${q}\nbody\n\`\`\`\n`)).toEqual([]);
  expect(rules(`\`\`\`${fallback}\nUse ${q}.\n\`\`\`\n`)).toEqual([
    "question-form",
  ]);
  expect(
    markdownBlocks(`\`\`\`js\nbody\n\`\`\`\n`).map(({ line, code, text }) => ({
      line,
      code,
      text,
    })),
  ).toEqual([{ line: 1, code: true, text: "body" }]);
  // Link reference definitions are invisible and resolve reference links.
  expect(rules(`[${q}]: /tool\n`)).toEqual([]);
  expect(
    rules(
      "Delegate to [the arbiter][ra].\n\n[ra]: ../../agents/review-arbiter.md\n",
    ),
  ).toEqual(["subagent-form"]);
  // Repeated line-start comments after an unmatched backtick run in linear time.
  const started = performance.now();
  rules(`Use ${q} \`tick\n${"<!-- x\n".repeat(4000)}`);
  expect(performance.now() - started).toBeLessThan(2000);
});

test("visible link and image destinations are checked for skill-directory paths and forms, and fenced definitions stay literal", () => {
  const dir = mkdtempSync(join(tmpdir(), "skill-forms-links-"));
  try {
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "run.ts"), "");
    writeFileSync(join(dir, "scripts", "my script.ts"), "");
    const linked = `${explained}\n\n[run](${DIR}/scripts/missing.ts) ![](${DIR}/scripts/img.png) [ok](${DIR}/scripts/my%20script.ts?v=1#top) [bad](${DIR}/scripts/my%20missing.ts#frag) [hash](${DIR}/scripts/a%23b.ts#frag) [file](file://${DIR}/scripts/file%20missing.ts#top)\n\n[ref][r]\n\n[r]: ${DIR}/scripts/ref-missing.ts#top\n`;
    expect(visibleSkillDirPaths(linked)).toEqual([
      "/scripts/missing.ts",
      "/scripts/img.png",
      "/scripts/my script.ts",
      "/scripts/my missing.ts",
      "/scripts/a#b.ts",
      "/scripts/file missing.ts",
      "/scripts/ref-missing.ts",
    ]);
    expect(
      formFindings("plugin/skills/x/SKILL.md", linked, true, dir).map(
        (f) => f.problem,
      ),
    ).toEqual([
      expect.stringContaining("/scripts/missing.ts does not exist"),
      expect.stringContaining("/scripts/img.png does not exist"),
      expect.stringContaining("/scripts/my missing.ts does not exist"),
      expect.stringContaining("/scripts/a#b.ts does not exist"),
      expect.stringContaining("/scripts/file missing.ts does not exist"),
      expect.stringContaining("/scripts/ref-missing.ts does not exist"),
    ]);
    expect(rules(`See [run](${DIR}/scripts/run.ts).\n`)).toEqual([
      "skill-dir-form",
    ]);
    expect(
      rules("See [run](%24%7BCLAUDE_SKILL_DIR%7D/scripts/run.ts).\n"),
    ).toEqual(["skill-dir-form"]);
    expect(rules(`See [link](https://example.test/?dir=${DIR}).\n`)).toEqual([
      "skill-dir-form",
    ]);
    expect(
      rules("See [link](https://example.test/#%24%7BCLAUDE_SKILL_DIR%7D).\n"),
    ).toEqual(["skill-dir-form"]);
    expect(rules(`![](${DIR}/scripts/img.png)\n`)).toEqual(["skill-dir-form"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const fencedDef =
    "Delegate to [the arbiter][ra].\n\n```\n[ra]: ../../agents/review-arbiter.md\n```\n";
  expect(markdownBlocks(fencedDef).map((b) => b.line)).toEqual([1, 3]);
  // Backslash-escaped destinations still unescape for both arbiter and path checks.
  expect(
    rules("Delegate to [the arbiter](../../agents/review\\-arbiter.md).\n"),
  ).toEqual(["subagent-form"]);
  expect(visibleSkillDirPaths(`[esc](${DIR}/scripts/a\\_b.ts)\n`)).toEqual([
    "/scripts/a_b.ts",
  ]);
});
