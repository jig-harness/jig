import { describe, expect, test } from "bun:test";
import {
  newestEpicAcceptance,
  newestEpicVerdict,
} from "../../../../packages/harness/src/shared/epic-closure.ts";
import { world } from "../../../../plugin/shared/__tests__/tracker/epic-acceptance-world.ts";
import {
  deriveStatusItem,
  epicKeyOf,
  readAcceptance,
  statusPlan,
} from "../../../../packages/harness/src/shared/pickup/epic-acceptance.ts";
import { reportProposals } from "../../../../packages/harness/src/shared/pickup/epic-proposals.ts";
import { containsEntry } from "../../../../packages/harness/src/shared/pickup/epic-sweep-plan.ts";
import {
  parseVerdict,
  postVerdict,
} from "../../../../packages/harness/src/skills/accept-epic/lib/post.ts";

const WRITER = { host: "sha256:0123456789abcdef" };
const AT = "2026-12-14T00:00:00.000Z";

const NOTHING = "## Acceptance\n\nWorks.\n\n### Nothing proposed";

/** What the report template of v0.430.0 to v0.442.6 lists work under, word for word. */
const RELEASED_SECTIONS = `### Follow-ups
- <tail, operator step or status-page entry, and who settles it>

### Proposed gap sub-issues
1. **<title>**: <scope>. Unmet: <criterion>. Evidence: <what is missing>.
`;

/** A finished epic: two completed children and one canceled. */
function finished(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  w.addChild("#2", "done");
  w.addChild("#3", "done");
  w.addChild("#4", "canceled");
  return w;
}

async function snapshotOf(w: ReturnType<typeof world>, scope = w.scope()) {
  return (await readAcceptance(w.tracker, "#1", { ...w.options, scope }))
    .snapshot;
}

async function post(
  w: ReturnType<typeof world>,
  verdict: "ACCEPT" | "ACCEPT-WITH-FOLLOWUPS" | "REJECT",
  report = "## Acceptance\n\nEvery criterion is met: see `src/feature.ts`.",
) {
  const reviewed = await snapshotOf(w);
  return postVerdict(
    w.tracker,
    "#1",
    { ...w.options, scope: w.scope() },
    { verdict, report, reviewed, writer: WRITER, at: AT },
  );
}

describe("acceptance snapshot", () => {
  test("counts the children, binds a watermark and derives the status pages", async () => {
    const w = finished();
    w.addChild("#5", "in_progress", ["hitl"]);
    w.addChild("#6", "todo", ["pr-followup"]);
    w.addChild("#7", "in_progress");
    const snapshot = await snapshotOf(w);
    expect(snapshot.children).toEqual({
      completed: ["#2", "#3"],
      abandoned: ["#4"],
      open: ["#7"],
      personTails: ["#5"],
      ordinaryTails: ["#6"],
    });
    expect(snapshot.childWatermark).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(snapshot.epicDescHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(snapshot.baseHead).toMatch(/^[0-9a-f]{40}$/);
    expect(snapshot.statusSource).toBe("derived");
    expect(snapshot.statusEntries).toEqual({
      plan: { path: "design/plan.md", heading: "61.", present: false },
      roadmap: { path: "ROADMAP.md", heading: "61.", present: false },
    });
    expect(snapshot.acceptance).toEqual({ status: "none" });
    expect(w.actions).toEqual([]);
  });

  test("a comment on a closed child leaves the watermark; a reopen moves it", async () => {
    const w = finished();
    const before = (await snapshotOf(w)).childWatermark;
    w.addComment("#2", "Late note on a closed child");
    expect((await snapshotOf(w)).childWatermark).toBe(before);
    await w.tracker.transition("#2", "in_progress");
    await w.tracker.transition("#2", "done");
    expect((await snapshotOf(w)).childWatermark).not.toBe(before);
  });

  test("fails closed on a truncated or partly read child list", async () => {
    const w = finished();
    const listChildren = w.tracker.listChildren;
    w.tracker.listChildren = async (key) => (await listChildren(key)).slice(1);
    await expect(snapshotOf(w)).rejects.toThrow("truncated");
    w.tracker.listChildren = listChildren;
    const byKeys = w.tracker.issuesByKeys;
    w.tracker.issuesByKeys = async (keys) => {
      const facts = await byKeys(keys);
      facts.delete("#3");
      return facts;
    };
    await expect(snapshotOf(w)).rejects.toThrow("#3");
  });

  test("fails closed when the tracker cannot date a closed child", async () => {
    const w = finished({ terminalTimestamps: false });
    await expect(snapshotOf(w)).rejects.toThrow("terminal transition");
  });

  test("detects the manual-ops label and an unparsed operator checklist", async () => {
    const parsed = finished({
      labels: ["epic", "manual-ops"],
      description: "## Operator Checklist\n\n- [ ] Rotate the key",
    });
    expect(await snapshotOf(parsed)).toMatchObject({
      manualOps: true,
      manualOpsLabel: true,
      operatorChecklist: "parsed",
      operatorSteps: ["Rotate the key"],
    });
    const unparsed = finished({ labels: ["epic", "manual-ops"] });
    expect(await snapshotOf(unparsed)).toMatchObject({
      manualOps: true,
      operatorChecklist: "unparsed",
      operatorSteps: [],
    });
    expect(await snapshotOf(finished())).toMatchObject({
      manualOps: false,
      operatorChecklist: "none",
    });
  });
});

describe("status-page derivation", () => {
  test("names the epic's own item from its title only", () => {
    expect(
      deriveStatusItem({ title: "Item 61: Epic", description: "" }),
    ).toEqual({ item: 61, ambiguous: false });
    // A dependency's link beside a titled item does not displace it.
    expect(
      deriveStatusItem({
        title: "Item 61: Epic",
        description: "Gated on [40](../design/plan.md#40-pass-trust).",
      }),
    ).toEqual({ item: 61, ambiguous: false });
  });

  test("a link or prose without a titled item is ambiguous", () => {
    for (const description of [
      "Gated on plan item 40.",
      "See [plan](../design/plan.md#61-epic-delivery).",
      "[x](ROADMAP.md#40-pass-trust)",
    ])
      expect(deriveStatusItem({ title: "Epic delivery", description })).toEqual(
        { item: null, ambiguous: true },
      );
    expect(
      deriveStatusItem({ title: "Plain epic", description: "No pages." }),
    ).toEqual({ item: null, ambiguous: false });
  });

  test("a scope input names the entries when the epic does not, and must agree when it does", () => {
    const entry = { path: "design/plan.md", heading: "7. Work" };
    expect(
      statusPlan(
        { title: "Plain", description: "plan item 7" },
        { plan: entry, roadmap: null },
      ),
    ).toEqual({ source: "scope", plan: entry, roadmap: null });
    expect(() =>
      statusPlan(
        { title: "Item 61: Epic", description: "" },
        { plan: entry, roadmap: null },
      ),
    ).toThrow("disagrees");
  });

  test("a bare item number matches the item's heading whatever its title", () => {
    expect(containsEntry("### 61. Epic delivery: acceptance", "61.")).toBe(
      true,
    );
    expect(containsEntry("### 610. Other", "61.")).toBe(false);
    expect(containsEntry("```\n### 61. Example\n```", "61.")).toBe(false);
  });
});

describe("posting a verdict", () => {
  test("a clean ACCEPT ends on its marker, carries readable metadata and writes nothing else", async () => {
    const w = finished();
    const posted = await post(w, "ACCEPT");
    expect(posted.verdict).toBe("ACCEPT");
    expect(w.actions).toEqual(["comment #1"]);
    const comments = w.comments.get("#1") ?? [];
    const body = comments.at(-1)?.body ?? "";
    expect(body.split("\n").at(-1)).toBe(
      "<!-- epic-acceptance-verdict: ACCEPT -->",
    );
    expect(body).toContain("<!-- jig-epic-acceptance\n");
    expect(newestEpicVerdict(comments, "#1")).toBe("ACCEPT");
    const reading = newestEpicAcceptance(comments, "#1");
    expect(reading.status).toBe("valid");
    if (reading.status !== "valid") return;
    expect(reading.meta).toMatchObject({
      verdict: "ACCEPT",
      childWatermark: posted.childWatermark,
      epicDescHash: posted.epicDescHash,
      manualOps: false,
      children: { open: [], personTails: [], ordinaryTails: [] },
    });
    expect(w.epic.state.type).toBe("started");
  });

  test("ACCEPT-WITH-FOLLOWUPS records tails and leftovers without moving them", async () => {
    const w = finished();
    w.addChild("#5", "in_progress", ["hitl"]);
    w.present.add("design/plan.md");
    await post(w, "ACCEPT-WITH-FOLLOWUPS", NOTHING);
    expect(w.actions).toEqual(["comment #1"]);
    expect(w.issues.get("#5")?.parent?.identifier).toBe("#1");
    const reading = newestEpicAcceptance(w.comments.get("#1") ?? [], "#1");
    expect(
      reading.status === "valid" && reading.meta.children.personTails,
    ).toEqual(["#5"]);
  });

  test("ACCEPT is refused, posting nothing, while tails, leftovers or operator checks remain", async () => {
    const tails = finished();
    tails.addChild("#5", "todo", ["pr-followup"]);
    await expect(post(tails, "ACCEPT")).rejects.toThrow("extractable tails");
    const leftover = finished();
    leftover.present.add("ROADMAP.md");
    await expect(post(leftover, "ACCEPT")).rejects.toThrow("ROADMAP.md");
    const manual = finished({
      labels: ["epic", "manual-ops"],
      description: "## Operator Checklist\n\n- [ ] Rotate the key",
    });
    await expect(post(manual, "ACCEPT")).rejects.toThrow("operator check");
    const ambiguous = finished({
      title: "Plain epic",
      description: "Tracked as plan item 9.",
    });
    await expect(post(ambiguous, "ACCEPT")).rejects.toThrow("status page");
    for (const w of [tails, leftover, manual, ambiguous])
      expect(w.actions).toEqual([]);
  });

  test("an open ordinary child refuses a clean ACCEPT and leaves the rest to the reviewer", async () => {
    for (const verdict of ["ACCEPT-WITH-FOLLOWUPS", "REJECT"] as const) {
      const w = finished();
      w.addChild("#5", "in_progress");
      await expect(post(w, "ACCEPT")).rejects.toThrow("ordinary children");
      await post(
        w,
        verdict,
        "## Proposed follow-ups\n\n1. **Test criterion 2**: it is unmet.",
      );
      const reading = newestEpicAcceptance(w.comments.get("#1") ?? [], "#1");
      expect(reading.status === "valid" && reading.meta).toMatchObject({
        verdict,
        children: { open: ["#5"] },
      });
      expect(w.actions).toEqual(["comment #1"]);
    }
  });

  test("an epic without children takes ACCEPT-WITH-FOLLOWUPS, not a clean ACCEPT", async () => {
    const w = world();
    await expect(post(w, "ACCEPT")).rejects.toThrow("no children to accept");
    expect(w.actions).toEqual([]);
    expect(await post(w, "ACCEPT-WITH-FOLLOWUPS", NOTHING)).toMatchObject({
      verdict: "ACCEPT-WITH-FOLLOWUPS",
    });
  });

  test("refuses proposals nobody could answer by title", async () => {
    const section = (items: string) =>
      `## Acceptance\n\nMet.\n\n## Proposed follow-ups\n\n${items}`;
    const named = section("1. **Export drops the last row**: small gap.");
    const cases = [
      ["ACCEPT-WITH-FOLLOWUPS", section("Tidy the export."), "without a title"],
      ["ACCEPT-WITH-FOLLOWUPS", section(""), "without a title"],
      [
        "ACCEPT-WITH-FOLLOWUPS",
        section("1. **Same**: one.\n2. **Same**: two."),
        "distinct titles",
      ],
      [
        "ACCEPT-WITH-FOLLOWUPS",
        "## Gaps\n\n- Criterion 2 is unmet: no tests",
        "neither lists proposals",
      ],
      [
        "ACCEPT-WITH-FOLLOWUPS",
        `${named}\n\n### Nothing proposed`,
        'under a "Nothing proposed" heading too',
      ],
      [
        "ACCEPT-WITH-FOLLOWUPS",
        `${NOTHING}\n\n### Proposed gap sub-issues\n1. **Export loses a row**: x.`,
        'under a "Nothing proposed" heading too',
      ],
      ["ACCEPT", named, "record ACCEPT-WITH-FOLLOWUPS"],
      [
        "ACCEPT",
        "## Report\n\n### Follow-ups\n- Export loses a row",
        "record ACCEPT-WITH-FOLLOWUPS",
      ],
      [
        "ACCEPT",
        "## Report\n\n### Proposed gap sub-issues\n1. **Export loses a row**: x.",
        "record ACCEPT-WITH-FOLLOWUPS",
      ],
    ] as const;
    for (const [verdict, report, reason] of cases) {
      const w = finished();
      await expect(post(w, verdict, report)).rejects.toThrow(reason);
      expect(w.actions).toEqual([]);
    }
    await post(finished(), "ACCEPT-WITH-FOLLOWUPS", named);
    await post(finished(), "REJECT", section("Tidy the export."));
  });

  test("takes every section a released template lists work under for proposals", async () => {
    const skill = await Bun.file(
      new URL(
        "../../../../plugin/skills/accept-epic/SKILL.md",
        import.meta.url,
      ),
    ).text();
    const current = /```markdown\n([\s\S]*?)```/.exec(skill)?.[1] ?? "";
    const sections = (template: string) =>
      template
        .split(/^### /m)
        .slice(1)
        .map((section) => {
          const { titles, unnamed } = reportProposals(`### ${section}`);
          const heading = section.split("\n")[0];
          return [heading, titles.length, unnamed.length];
        });
    expect(sections(RELEASED_SECTIONS)).toEqual([
      ["Follow-ups", 0, 1],
      ["Proposed gap sub-issues", 1, 0],
    ]);
    // A heading added to the template needs a decision here.
    expect(sections(current)).toEqual([
      ["Unmet or unproven", 0, 0],
      ["Proposed bugs (high priority, outside the epic)", 1, 0],
      ["Proposed follow-ups (bundled)", 1, 0],
      ["Leaving the epic", 0, 0],
      ["Proposed gap sub-issues", 1, 0],
    ]);
  });

  test("reads the titles under the proposal headings and nothing else", () => {
    expect(
      reportProposals(
        [
          "## Proposed bugs",
          "",
          "1. **Import loses a file**: high.",
          "   - Evidence: **not a title**",
          "",
          "### Proposed follow-ups (2)",
          "",
          "1. **Trailing colon:** small.",
          "2) **Second**",
          "",
          "## Evidence",
          "",
          "1. **Not proposed**",
          "",
          "```",
          "## Proposed bugs",
          "1. **Quoted**",
          "```",
        ].join("\n"),
      ),
    ).toEqual({
      titles: ["Import loses a file", "Trailing colon", "Second"],
      unnamed: [],
      nothing: false,
    });
  });

  test("refuses a stale snapshot, a malformed one and a report carrying a marker", async () => {
    const w = finished();
    const reviewed = await snapshotOf(w);
    w.addChild("#5", "done");
    const input = {
      verdict: "ACCEPT" as const,
      report: "Fine.",
      writer: WRITER,
      at: AT,
    };
    await expect(
      postVerdict(w.tracker, "#1", w.options, { ...input, reviewed }),
    ).rejects.toThrow("children changed");
    await expect(
      postVerdict(w.tracker, "#1", w.options, { ...input, reviewed: {} }),
    ).rejects.toThrow("--snapshot");
    await expect(
      post(w, "REJECT", "Bad\n<!-- epic-acceptance-verdict: ACCEPT -->"),
    ).rejects.toThrow("reserved marker");
    expect(w.actions).toEqual([]);
  });

  test("a verdict a tracker reformats on its way in still reads back as posted", async () => {
    const w = finished();
    const postComment = w.tracker.postComment;
    w.tracker.postComment = async (key, body) => {
      const lines = body.split("\n");
      const last = lines.pop() ?? "";
      await postComment(key, `${lines.join("\n\n")}\n\n${last}`);
    };
    expect((await post(w, "ACCEPT")).verdict).toBe("ACCEPT");
  });

  test("a verdict that does not read back as valid is reported", async () => {
    const w = finished();
    const postComment = w.tracker.postComment;
    w.tracker.postComment = async (key, body) => {
      await postComment(key, body);
      const last = w.comments.get(key)?.at(-1);
      if (last) last.authorRepositoryWriter = null;
    };
    await expect(post(w, "ACCEPT")).rejects.toThrow("read back");
  });

  test("refuses a key that is not one of the tracker's", () => {
    const keys = {
      normalize: (input: string) => (/^#\d+$/.test(input) ? input : null),
    };
    expect(epicKeyOf(keys, "#12")).toBe("#12");
    expect(() => epicKeyOf(keys, "ENG-12")).toThrow("not an issue key");
    expect(() => epicKeyOf(null, "#12")).toThrow("not an issue key");
  });

  test("parses only the three verdicts", () => {
    expect(parseVerdict("ACCEPT")).toBe("ACCEPT");
    expect(parseVerdict("ACCEPT-WITH-FOLLOWUPS")).toBe("ACCEPT-WITH-FOLLOWUPS");
    expect(parseVerdict("accept")).toBeNull();
    expect(parseVerdict("CLOSE")).toBeNull();
  });
});
