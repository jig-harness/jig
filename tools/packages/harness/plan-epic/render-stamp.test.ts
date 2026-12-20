/** The stamp that ends a rendered section, splicing a section into a description, and refusing what was edited after stamping. */

import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../../plugin/shared/time.ts";
import { computeChangeset } from "../../../../packages/harness/src/skills/plan-epic/lib/changeset.ts";
import { lint } from "../../../../packages/harness/src/skills/plan-epic/lib/lint.ts";
import type { Child } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { checkPlan } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import {
  liveRenderHash,
  liveStructureHash,
  readStamp,
  recoverPlan,
  renderPlan,
  spliceSection,
} from "../../../../packages/harness/src/skills/plan-epic/lib/render.ts";
import { initPlan } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import {
  block,
  child,
  normalizeLikeLinear,
  plan,
  snapshot,
  stateBy,
} from "./fixtures.ts";
import { createHash } from "node:crypto";

const at = (iso: string) => parseMs(iso);

describe("render: the stamp, splicing and what a re-plan recovers", () => {
  const snap = () => {
    const s = snapshot([
      child("ENG-2", { size: "large" }),
      child("ENG-3"),
      child("ENG-4"),
      child("ENG-5", { state: stateBy("Done") }),
    ]);
    return s;
  };
  const p = plan({
    edges: [
      {
        from: "ENG-2",
        to: "ENG-3",
        kind: "dependency",
        reason: "needs the API",
      },
      {
        from: "ENG-77",
        to: "ENG-4",
        kind: "dependency",
        reason: "upstream contract",
      },
    ],
    lanes: [
      { name: "backend", issues: ["ENG-2", "ENG-3"] },
      { name: "docs", issues: ["ENG-4"] },
    ],
    batches: [{ issues: ["ENG-3", "ENG-4"], reason: "same area" }],
  });

  it("upgrades a trustworthy v1 stamp as a mechanical render row", () => {
    const s = snapshot([child("ENG-2"), child("ENG-3")]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "API first" },
      ],
      lanes: [{ name: "API", issues: ["ENG-2", "ENG-3"] }],
    });
    // A real v1 layout uses bands, lanes and a blockers list. A v2 body with
    // only its stamp changed would never exercise recovery of those sections.
    const body = [
      "## Execution Plan",
      "",
      "> Rendered by `/plan-epic` from its plan and the live graph — re-run `/plan-epic ENG-1` to change it; edits inside this section are overwritten.",
      "",
      "**Intent:** A before B",
      "",
      "### Recommended Execution Order",
      "",
      "Bands summarise the graph; they are not barriers — an item starts as soon as its own blockers land.",
      "",
      "**Band 1** — no open blocker inside the epic",
      "",
      "- ENG-2 Title ENG-2 · `small` · lane: API",
      "",
      "**Band 2**",
      "",
      "- ENG-3 Title ENG-3 · `small` · lane: API · after ENG-2",
      "",
      "### Lanes",
      "",
      "A lane groups a conflict surface (same files, same mutable data); separate lanes run in parallel worktrees. The order shown follows the wired blockers — a lane does not itself serialize its items, so two members with no blocking edge between them can still be picked up together. Wire one if they must not run concurrently.",
      "",
      "- **API:** ENG-2 → ENG-3",
      "",
      "### Critical path",
      "",
      "`ENG-2 → ENG-3` — 4 points (xs 1 · small 2 · medium 4 · large 8 · xl 16)",
      "",
      "### Blockers",
      "",
      "- ENG-2 blocks ENG-3 — dependency: API first",
      "",
    ].join("\n");
    const hash = createHash("sha256")
      .update(body.replace(/\s+$/, ""))
      .digest("hex")
      .slice(0, 12);
    const structure = readStamp(renderPlan(s, decision))?.structure as string;
    const v1 = `${body}\n\`plan-epic:v1 structure=${structure} render=${hash}\``;
    s.epic.description = spliceSection(s.epic.description, v1).description;
    expect(
      recoverPlan(s.epic.description)?.edgeReasons.get("ENG-2>ENG-3"),
    ).toEqual({
      kind: "dependency",
      reason: "API first",
    });
    const upgradedPlan = initPlan(s);
    expect(upgradedPlan.criticalPathRationale).toContain("ENG-2 → ENG-3");
    expect(checkPlan(s, upgradedPlan)).toEqual([]);
    const row = computeChangeset(s, upgradedPlan).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(row?.needsApproval).toBe(false);
    expect(row?.op.op === "renderPlan" ? row.op.markdown : "").toContain(
      "plan-epic:v2",
    );
    block(s, "ENG-3", "ENG-2");
    const cyclic = initPlan(s);
    expect(cyclic.criticalPathRationale).toMatch(/^TODO/);
    expect(
      checkPlan(s, cyclic).some((problem) => problem.includes("cycle")),
    ).toBe(true);
  });

  it("keeps planned minute and an empty changeset on a later unchanged run", () => {
    const s = snapshot([child("ENG-2", { priority: 2 }), child("ENG-3")]);
    const p2 = plan({
      lanes: [
        { name: "one", issues: ["ENG-2"] },
        { name: "two", issues: ["ENG-3"] },
      ],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, p2, at("2026-09-01T10:59:00Z")),
    ).description;
    expect(computeChangeset(s, p2).rows).toEqual([]);
    expect(readStamp(s.epic.description)?.planned).toBe("2026-09-01T10:59Z");
    expect(s.epic.description).not.toContain("plan-epic-edge:");
  });

  it("detects a changed hitl label and refreshes the displayed gate", () => {
    const s = snapshot([child("ENG-2")]);
    const decision = plan({
      lanes: [{ name: "work", issues: ["ENG-2"] }],
    });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision, at("2026-09-01T10:40:00Z")),
    ).description;
    (s.children[0] as Child).labels.push("hitl");
    expect(lint(s).map((finding) => finding.code)).toContain("plan-stale");
    const row = computeChangeset(s, decision).rows.find(
      (candidate) => candidate.op.op === "renderPlan",
    );
    expect(row?.op.op === "renderPlan" ? row.op.markdown : "").toContain(
      "n_ENG_2{{",
    );
  });

  it("preserves planned time when only the structure stamp needs refresh", () => {
    const s = snapshot([child("ENG-2")]);
    const decision = plan({ lanes: [{ name: "work", issues: ["ENG-2"] }] });
    s.epic.description = spliceSection(
      s.epic.description,
      renderPlan(s, decision, at("2026-09-01T10:40:00Z")),
    ).description.replace(/structure=[0-9a-f]{12}/, "structure=000000000000");
    const row = computeChangeset(s, decision).rows.find(
      (candidate) => candidate.op.op === "renderPlan",
    );
    expect(row?.needsApproval).toBe(false);
    expect(row?.op.op === "renderPlan" ? row.op.markdown : "").toContain(
      "planned=2026-09-01T10:40Z",
    );
  });

  it("is deterministic and carries a stamp whose structure matches the applied state", () => {
    const s = snap();
    const plannedAt = at("2026-09-28T10:40:00Z");
    const md = renderPlan(s, p, plannedAt);
    expect(renderPlan(s, p, plannedAt)).toBe(md);
    expect(md).toContain("**Critical path (10 pts):** ENG-2 → ENG-3");
    expect(md).toContain("ENG-77 (dependency)");
    expect(md).toContain("**Closed:** ENG-5 (Done)");
    const stamp = readStamp(md);
    expect(stamp).not.toBeNull();
    block(s, "ENG-2", "ENG-3");
    const d4 = s.children.find((c) => c.identifier === "ENG-4") as Child;
    d4.inverseRelations.push({
      type: "blocks",
      other: {
        identifier: "ENG-77",
        title: "t",
        priority: 3,
        state: { name: "Todo", type: "unstarted" },
        labels: [],
      },
    });
    expect(liveStructureHash(s)).toBe(stamp?.structure as string);
  });

  it("splice: appends when absent, replaces its own stamped section in place", () => {
    const md = renderPlan(snap(), p);
    const first = spliceSection(
      "## Outcome\n\nX\n\n## Acceptance\n\n- [ ] y",
      md,
    );
    expect(first.replaced).toBe("absent");
    const withTail = `${first.description}\n## Later\n\nkeep me\n`;
    const second = spliceSection(withTail, md.replace("A before B", "changed"));
    expect(second.replaced).toBe("stamped");
    expect(second.description).toContain("## Acceptance");
    expect(second.description).toContain("keep me");
    expect(second.description.match(/## Execution Plan/g)?.length).toBe(1);
  });

  it("bounds a legacy level-three plan at the next level-three heading", () => {
    const old = "### Execution Plan\n\nold plan\n\n### Acceptance\n\nkeep this";
    const result = spliceSection(old, renderPlan(snap(), p));
    expect(result.replaced).toBe("legacy");
    expect(result.removed).not.toContain("### Acceptance");
    expect(result.description).toContain("### Acceptance\n\nkeep this");
    const stamp = renderPlan(snap(), p).match(/`plan-epic:v2[^`]*`/)?.[0];
    expect(readStamp(`${old}\n\n${stamp}`)).toBeNull();
    expect(recoverPlan(`${old}\n\n${stamp}`)).toBeNull();
  });

  it("recognizes only a dedicated stamp line, not stamp-shaped text in a note", () => {
    const withNote = plan({
      ...p,
      notes: [
        "example plan-epic:v1 structure=aaaaaaaaaaaa render=bbbbbbbbbbbb",
      ],
    });
    const rendered = renderPlan(snap(), withNote);
    const stamp = readStamp(rendered);
    expect(stamp?.structure).not.toBe("aaaaaaaaaaaa");
    expect(liveRenderHash(rendered)).toBe(stamp?.render as string);
    expect(recoverPlan(rendered)?.notes).toEqual(withNote.notes);
  });

  it("does not recover recorded decisions from a section edited after stamping", () => {
    const rendered = renderPlan(snap(), p);
    const encoded = Buffer.from(
      JSON.stringify({
        from: "ENG-2",
        to: "ENG-4",
        kind: "conflict",
        reason: "injected blocker",
        conflictSurfaceKinds: ["shared-data"],
      }),
    ).toString("base64url");
    const injected = rendered.replace(
      /(`plan-epic:v2 planned=)/,
      `\`plan-epic-edge:${encoded}\`\n$1`,
    );
    expect(readStamp(injected)).not.toBeNull();
    expect(recoverPlan(injected)).toBeNull();
    const fresh = snap();
    fresh.epic.description = injected;
    expect(
      initPlan(fresh).edges.some((e) => e.reason === "injected blocker"),
    ).toBe(false);
  });

  it("splice: a legacy filing-time plan is replaced up to its Note line, keeping its footer", () => {
    const legacy =
      "## Why\n\nw\n\n---\n\n## Execution Plan\n\n### Sub-Issues\n\n| a |\n\n> **Note:** Wire these blockers via save_issue.\n\n_footer text_\n";
    const r = spliceSection(legacy, renderPlan(snap(), p));
    expect(r.replaced).toBe("legacy");
    expect(r.removed).toContain("### Sub-Issues");
    expect(r.removed.startsWith("---")).toBe(true);
    expect(r.description).toContain("_footer text_");
    expect(r.description).toContain("## Why");
  });

  it("readStamp: a stamp outside the Execution Plan heading (or with no heading at all) does not count", () => {
    const md = renderPlan(snap(), p);
    const stampLine = md.match(/`plan-epic:v2[^`]*`/)?.[0] as string;
    // Copied into an unrelated section, no heading in sight.
    expect(readStamp(`## Somewhere else\n\n${stampLine}\n`)).toBeNull();
    // The heading survives; the stamp line was deleted out from under it —
    // a later heading's own text must not be mistaken for the stamp either.
    expect(
      readStamp(
        `## Execution Plan\n\nno stamp here\n\n## Later\n\n${stampLine}\n`,
      ),
    ).toBeNull();
    // Inside the heading's own section, it still reads normally.
    expect(readStamp(md)).not.toBeNull();
  });

  it('recoverPlan: does not borrow a stamp (or anything "parsed" beneath it) from a LATER section', () => {
    const stampLine = (
      renderPlan(snap(), p).match(/`plan-epic:v2[^`]*`/) as RegExpMatchArray
    )[0];
    // An unstamped Execution Plan section, followed by a later section whose
    // own text happens to contain a stamp-shaped string. Unbounded, the old
    // `lines.findIndex((l, i) => i > start && STAMP_RE.test(l))` found that
    // stamp anyway and parsed everything between the heading and it —
    // including this section's own Intent line — as though the plan were
    // genuinely stamped.
    const description = [
      "## Execution Plan",
      "",
      "**Intent:** should never be recovered — this section has no stamp",
      "",
      "## Later",
      "",
      `unrelated text ${stampLine} still unrelated`,
    ].join("\n");
    expect(recoverPlan(description)).toBeNull();
  });

  it("survives a tracker's Markdown normalisation (bullets, nested bullets, reflowed tables, blank lines, trailing spaces)", () => {
    const s = snapshot([
      child("ENG-2", { size: "large", priority: 2 }),
      child("ENG-3", { priority: 2 }),
      child("ENG-4", { priority: 3 }),
    ]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: "needs the API",
        },
      ],
      lanes: [
        { name: "backend", issues: ["ENG-2", "ENG-3"] },
        { name: "docs", issues: ["ENG-4"] },
      ],
      batches: [{ issues: ["ENG-3", "ENG-4"], reason: "same area" }],
      notes: [
        "Parent note\n  - nested follow-up item\n    - deeper nested detail",
        "Second note",
      ],
    });
    const rendered = renderPlan(s, decision, at("2026-09-28T10:40:00Z"));
    const spliced = spliceSection(s.epic.description, rendered).description;
    // Apply Linear's normalisation plus blank-line, loose-list and trailing-space drift.
    const normalized = normalizeLikeLinear(spliced)
      .replace(/\n\n/g, "\n\n\n")
      .replace(/^(\* Second note)/m, "\n$1")
      .replace(/^(\| Step .*)$/m, "$1   ")
      .replace(/\n/g, "\r\n");

    // Sanity check: the table actually was reflowed and bullets rewritten.
    expect(normalized).toContain("* Parent note");
    expect(normalized).toContain("  * nested follow-up item");
    expect(normalized).toMatch(/\| 1a\s+\|/);
    expect(normalized).toMatch(/\| ---- \| -+/);

    const stamp = readStamp(normalized);
    expect(stamp).not.toBeNull();
    expect(liveRenderHash(normalized)).toBe(stamp?.render as string);

    s.epic.description = normalized;
    expect(
      computeChangeset(s, decision).rows.some((r) => r.op.op === "renderPlan"),
    ).toBe(false);
    expect(lint(s).map((f) => f.code)).not.toContain("plan-stale");
    const recovered = recoverPlan(normalized);
    expect(recovered?.lanes).toEqual(decision.lanes);
    expect(recovered?.edgeReasons.get("ENG-2>ENG-3")).toEqual({
      kind: "dependency",
      reason: "needs the API",
    });
  });

  it("still flags a genuine hand edit inside a tracker-normalised section", () => {
    const s = snapshot([
      child("ENG-2", { size: "large", priority: 2 }),
      child("ENG-3", { priority: 2 }),
    ]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: "needs the API",
        },
      ],
      lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3"] }],
    });
    const normalized = normalizeLikeLinear(
      spliceSection(
        s.epic.description,
        renderPlan(s, decision, at("2026-09-28T10:40:00Z")),
      ).description,
    );

    // 1. A changed cell value inside the reflowed step table.
    const editedCell = normalized.replace("needs the API", "needs the schema");
    expect(liveRenderHash(editedCell)).not.toBe(readStamp(editedCell)?.render);
    s.epic.description = editedCell;
    expect(lint(s).map((f) => f.code)).toContain("plan-stale");
    const cellRow = computeChangeset(s, decision).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(cellRow?.needsApproval).toBe(true);

    // 2. A changed sentence in the rendered prose.
    const editedProse = normalized.replace(
      "Parallel steps share a number",
      "Steps run sequentially",
    );
    expect(liveRenderHash(editedProse)).not.toBe(
      readStamp(editedProse)?.render,
    );
    s.epic.description = editedProse;
    expect(lint(s).map((f) => f.code)).toContain("plan-stale");
    const proseRow = computeChangeset(s, decision).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(proseRow?.needsApproval).toBe(true);

    // 3. A removed row from the reflowed step table.
    const removedRow = normalized
      .split("\n")
      .filter((l) => !/^\| 2\s+\|/.test(l))
      .join("\n");
    expect(liveRenderHash(removedRow)).not.toBe(readStamp(removedRow)?.render);
    s.epic.description = removedRow;
    expect(lint(s).map((f) => f.code)).toContain("plan-stale");
    const removedTableRow = computeChangeset(s, decision).rows.find(
      (r) => r.op.op === "renderPlan",
    );
    expect(removedTableRow?.needsApproval).toBe(true);
  });
});

describe("a step table whose cells hold characters the planner writes as entities", () => {
  const special = {
    title: "Fix A & B <draft> | notes",
    lane: "Gateway architecture & docs <v2> | split",
    reason: "needs A & B <first> | then C",
  };
  const entityKeys = ["&amp;", "&lt;", "&gt;", "&#124;"];
  const fresh = () => {
    const s = snapshot([
      child("ENG-2", { title: special.title }),
      child("ENG-3"),
    ]);
    block(s, "ENG-2", "ENG-3");
    const decision = plan({
      edges: [
        {
          from: "ENG-2",
          to: "ENG-3",
          kind: "dependency",
          reason: special.reason,
        },
      ],
      lanes: [{ name: special.lane, issues: ["ENG-2", "ENG-3"] }],
    });
    return { s, decision };
  };
  /**
   * What a tracker's Markdown round trip stores: the entities decoded on save.
   * A decoded pipe would split its row into extra columns, so only the hash
   * test decodes it (`withPipe`).
   */
  const decodeOnSave = (md: string, withPipe = false) =>
    md
      .split("\n")
      .map((line) =>
        /^\| \d+[a-z]* \|/.test(line)
          ? line
              .replace(/&#124;/g, withPipe ? "|" : "&#124;")
              .replace(/&gt;/g, ">")
              .replace(/&lt;/g, "<")
              .replace(/&amp;/g, "&")
          : line,
      )
      .join("\n");

  it("renders entities in the step table, which is what the tracker then decodes", () => {
    const { s, decision } = fresh();
    const md = renderPlan(s, decision);
    const row = md.split("\n").find((l) => l.startsWith("| 1 |")) as string;
    expect(entityKeys.every((e) => row.includes(e))).toBe(true);
    expect(row).toContain("Fix A &amp; B &lt;draft&gt; &#124; notes");
    expect(decodeOnSave(md, true)).not.toBe(md);
  });

  it("reads the same hash before and after the tracker decodes the entities", () => {
    const { s, decision } = fresh();
    const md = renderPlan(s, decision);
    expect(liveRenderHash(md)).toBe(readStamp(md)?.render as string);
    expect(liveRenderHash(decodeOnSave(md))).toBe(
      readStamp(md)?.render as string,
    );
  });

  it("reads a tracker-decoded pipe as a hand edit, since its row cannot be read back", () => {
    const { s, decision } = fresh();
    const md = renderPlan(s, decision);
    expect(liveRenderHash(decodeOnSave(md, true))).not.toBe(
      readStamp(md)?.render as string,
    );
  });

  it("is neither stale nor owed a render row once the tracker has decoded it", () => {
    const { s, decision } = fresh();
    s.epic.description = decodeOnSave(
      spliceSection("## Outcome\n\nShip it.", renderPlan(s, decision))
        .description,
    );
    expect(lint(s).map((f) => f.code)).not.toContain("plan-stale");
    expect(
      computeChangeset(s, decision).rows.filter((r) =>
        r.key.startsWith("render:"),
      ),
    ).toEqual([]);
  });

  it("recovers the lane, title-bearing rows and edge reasons without drift", () => {
    const { s, decision } = fresh();
    const md = renderPlan(s, decision);
    for (const description of [md, decodeOnSave(md)]) {
      const recovered = recoverPlan(description);
      expect(recovered?.lanes.map((l) => l.name)).toEqual([special.lane]);
      expect(recovered?.edgeReasons.get("ENG-2>ENG-3")?.reason).toBe(
        special.reason,
      );
    }
  });

  it("still reads a real hand edit of a row as stale", () => {
    const { s, decision } = fresh();
    s.epic.description = decodeOnSave(renderPlan(s, decision)).replace(
      "Gateway architecture & docs",
      "Gateway architecture and docs",
    );
    expect(lint(s).map((f) => f.code)).toContain("plan-stale");
  });
});
