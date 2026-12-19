/**
 * Settle a run: one report row per arm, and how the run ends. It refuses to
 * end while an arm the run settles has no verdict, naming the arm, so a
 * pass cannot record done with an arm it never looked at.
 *
 * How a run ends, from its verdicts:
 * - a preview ends as a preview: it carried out nothing and claims nothing;
 * - any arm `unread` ends it `failed`: an obligation nobody could read is
 *   not known to be settled, and a person decides whether to run it again;
 * - otherwise any arm `pending` ends it as a wait: something settles by
 *   itself (a deploy, a release run) and the follow-up looks again later;
 * - otherwise it is `done`.
 *
 * After a merge, an item whose link is ambiguous (`links.ts`) ends the run
 * `failed` whatever the tracker arm recorded: nothing moved it, and a
 * person decides whether the merge delivers it.
 *
 * After a merge, a run whose tracker arm read its items settles only once
 * `item` has planned each of them, so the report can list every merged item
 * the follow-up leaves open, with its state and who closes it.
 */
import { resolve } from "node:path";
import { failed, ok, type Outcome } from "../../../../shared/outcome.ts";
import { armTags } from "../../../../shared/arm-tags.ts";
import { armTitle, repoArmOf } from "../../../../shared/followup/arms.ts";
import {
  leftOpen,
  type LeftOpen,
  type ReferencedItem,
  referencedItems,
} from "./item-status.ts";
import type { RunFile, Verdict } from "./run.ts";

/** The marker command, by the path a session runs it at. */
const MARKER = resolve(import.meta.dir, "../marker.ts");
/** Trusted startup settings, so the reviewed checkout's `.env` and `bunfig.toml` are not read. */
const BUNFIG = resolve(import.meta.dir, "../../../../runtime/bunfig.toml");

export type Ending = "done" | "wait" | "failed" | "preview";

/** One row of the report. */
export interface ReportRow {
  arm: string;
  title: string;
  /** A core arm, or one the repository declares in `followup.arms`. */
  source: "core" | "repository";
  verdict: Verdict | "skipped";
  items: string[];
  evidence: string;
}

export interface Settled {
  pr: number;
  mode: RunFile["facts"]["mode"];
  ending: Ending;
  rows: ReportRow[];
  /** The arms whose verdict decided a `wait` or `failed` ending. */
  because: string[];
  marker: number | null;
  /** The merged items the follow-up leaves open, with their state. */
  leftOpen: LeftOpen[];
  /** The items the merge names without closing them: left in their state. */
  referenced: ReferencedItem[];
}

/** Whether `arm` is one of the run's repository arms. */
function sourceOf(run: RunFile, arm: string): ReportRow["source"] {
  return repoArmOf(run.arms, arm) === undefined ? "core" : "repository";
}

function reportArchivedChecklists(run: RunFile, rows: ReportRow[]): void {
  const tracker = rows.find((row) => row.arm === "tracker");
  if (
    tracker &&
    tracker.verdict !== "skipped" &&
    run.facts.mode === "post-merge"
  ) {
    for (const plan of Object.values(run.items ?? {})) {
      if (!plan?.archivedChecklist) continue;
      tracker.verdict = "unread";
      tracker.evidence += ` ${plan.key} is archived and cannot receive its operator checklist.`;
      if (!tracker.items.includes(plan.key))
        tracker.items = [...tracker.items, plan.key];
    }
  }
}

function reportUnreadReferenceChecks(run: RunFile, rows: ReportRow[]): void {
  const tracker = rows.find((row) => row.arm === "tracker");
  const failures = run.archiveReferenceFailures ?? [];
  if (tracker === undefined || failures.length === 0) return;
  tracker.verdict = "unread";
  tracker.evidence += ` Archive status unread for ${failures.map((f) => `${f.key} (${f.code}): ${f.reason}`).join("; ")}.`;
  tracker.items = [
    ...new Set([...tracker.items, ...failures.map((f) => f.key)]),
  ];
}

/** The run's report and ending; refused, naming the arms, while an arm has no verdict. */
export function settle(run: RunFile): Outcome<Settled, "unsettled"> {
  const missing = run.arms.apply.filter((a) => run.verdicts[a] === undefined);
  if (missing.length > 0)
    return failed(
      "unsettled",
      `not settled: ${missing.map((a) => `${a} (${armTitle(a, run.arms)})`).join(", ")} ${missing.length === 1 ? "has" : "have"} no verdict; record one for each before the run ends`,
    );
  const unplanned = unplannedItems(run);
  if (unplanned.length > 0)
    return failed(
      "unsettled",
      `not settled: the tracker arm has no item plan for ${unplanned.join(", ")}; run item with the issue file of every item the merge closes, in one call, before the run ends`,
    );
  const rows = reportRows(run);
  reportArchivedChecklists(run, rows);
  reportUnreadReferenceChecks(run, rows);
  const referenced = referencedItems(
    run.facts,
    run.archivedReferences,
    run.archiveReferenceFailures,
  );
  const { ending, because } = endingOf(
    run.facts.mode,
    rows,
    referenced.some((r) => r.kind === "ambiguous"),
  );
  return ok({
    pr: run.pr,
    mode: run.facts.mode,
    ending,
    rows,
    because,
    marker: run.marker,
    leftOpen: leftOpen(run.items ?? {}),
    referenced,
  });
}

/**
 * The merged items the tracker arm moved without a plan: none in a preview,
 * where the tracker arm is skipped or unread because the item links could not
 * be read (an `unread` that records an ambiguous item still plans the
 * closing items).
 */
function unplannedItems(run: RunFile): string[] {
  if (run.facts.mode !== "post-merge" || !run.facts.itemRead) return [];
  if (!run.arms.apply.includes("tracker")) return [];
  // An `unread` verdict that records an ambiguous item leaves the closing
  // items to be planned; any other `unread` means the links were not read.
  const ambiguous = referencedItems(run.facts).some(
    (r) => r.kind === "ambiguous",
  );
  if (run.verdicts.tracker?.verdict === "unread" && !ambiguous) return [];
  return run.facts.items
    .map((i) => i.key)
    .filter((key) => run.items?.[key] === undefined);
}

/** One row per arm the run settled, then one per arm it skipped. */
function reportRows(run: RunFile): ReportRow[] {
  const settled = run.arms.apply.flatMap((arm) => {
    const v = run.verdicts[arm];
    return v === undefined
      ? []
      : [
          {
            arm,
            title: armTitle(arm, run.arms),
            source: sourceOf(run, arm),
            // What the arm's check left unread or pending stands until a
            // later check answers.
            verdict:
              v.check === "unread" || v.check === "pending"
                ? v.check
                : v.verdict,
            items: v.items,
            evidence: v.evidence,
          },
        ];
  });
  const skipped = run.arms.skipped.map((s) => ({
    arm: s.id,
    title: armTitle(s.id, run.arms),
    source: sourceOf(run, s.id),
    verdict: "skipped" as const,
    items: [],
    evidence: s.reason,
  }));
  return [...settled, ...skipped];
}

/** How a run of `mode` with these rows ends, and the arms that decided a wait or a failure. */
function endingOf(
  mode: RunFile["facts"]["mode"],
  rows: readonly ReportRow[],
  ambiguous: boolean,
): { ending: Ending; because: string[] } {
  const having = (verdict: Verdict) =>
    rows.filter((r) => r.verdict === verdict).map((r) => r.arm);
  if (mode === "preview") return { ending: "preview", because: [] };
  const unread = having("unread");
  if (ambiguous && !unread.includes("tracker")) unread.push("tracker");
  if (unread.length > 0) return { ending: "failed", because: unread };
  const pending = having("pending");
  return pending.length > 0
    ? { ending: "wait", because: pending }
    : { ending: "done", because: [] };
}

const VERDICT_WORDS: Record<ReportRow["verdict"], string> = {
  owed: "OWED",
  "not-owed": "NOT OWED",
  pending: "PENDING",
  unread: "UNREAD",
  skipped: "skipped",
};

/** A table cell's text: one line, its pipes escaped. */
function cell(text: string): string {
  // Escape a backslash first: otherwise an input ending in `\\` can escape
  // the escape we add for a following table delimiter.
  return text
    .replace(/\s+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .trim();
}

/** The report as Markdown: the table, then how to end the run. */
export function renderSettled(s: Settled): string {
  const owed = s.rows.filter((r) => r.verdict === "owed");
  const lines = [
    `Follow-up of PR #${s.pr} (${s.mode === "preview" ? "preview, before the merge" : "after the merge"})`,
    "",
    "| Arm | Verdict | Items | Evidence |",
    "|---|---|---|---|",
    ...s.rows.map(
      (r) =>
        `| ${cell(r.title)} (\`${r.arm}\`) | ${VERDICT_WORDS[r.verdict]} | ${cell(r.items.join(", ")) || "—"} | ${cell(r.evidence)} |`,
    ),
    "",
    owed.length === 0 && s.ending === "done" && s.leftOpen.length === 0
      ? "Nothing is owed."
      : `Owed: ${owed.length === 0 ? "none" : owed.map((r) => r.arm).join(", ")}.`,
    "",
    ...leftOpenLines(s.leftOpen),
    ...referencedLines(s.referenced),
    ...endingLines(s),
  ];
  return lines.join("\n");
}

/** The longest arm text `jig dispatch result … --arm` (on `main`'s release) takes. */
const ARM_MAX = 200;

/** A workflow run's link on the forge, as a deploy arm carries it. */
const RUN_LINK_TEXT =
  /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d{1,19}(?!\d)/g;

/** The pending arms and what each waits for, in one line short enough for `--arm`. */
export function pendingArm(s: Settled): string {
  const text = s.rows
    .filter((r) => r.verdict === "pending")
    .map((r) => `${r.arm}: ${r.evidence.replace(/\s+/g, " ").trim()}`)
    .join("; ");
  if (text.length <= ARM_MAX) return text;
  // The re-read settles an arm only when every tag and run it names is
  // done, so a shortened arm keeps the whole set or names none of it: a
  // partial set would let part of the wait release the rest.
  const deps = [...armTags(text), ...new Set(text.match(RUN_LINK_TEXT) ?? [])];
  const depText = deps.join(" ");
  const fits = depText.length <= ARM_MAX - 2;
  // Run links come out as spans, whatever wraps them, before the prose is cut.
  const prose = text
    .replace(RUN_LINK_TEXT, "")
    .split(" ")
    .filter((w) => w !== "" && armTags(w).length === 0)
    .join(" ");
  const room = fits ? ARM_MAX - 2 - depText.length : ARM_MAX - 1;
  let head = prose.slice(0, room);
  // A word the cut ran through is dropped whole.
  if (prose[room] !== undefined && prose[room] !== " ")
    head = head.replace(/\S*$/, "");
  head = head.trimEnd();
  return fits ? `${head}… ${depText}`.trim() : `${head}…`;
}

/** The merged items left open, one line each, for the report and the closing report. */
function leftOpenLines(open: readonly LeftOpen[]): string[] {
  if (open.length === 0) return [];
  return [
    "Merged items left open (name each in the closing report, with its state):",
    ...open.map(
      (o) =>
        `- ${o.key}: left open in ${o.state}${o.waitsOn.length === 0 ? "" : `, waiting on ${o.waitsOn.join("; ")}`}. ${o.closing}`,
    ),
    "",
  ];
}

/** The items the merge names without closing them, one line each: referenced, or ambiguous and left for a person. */
function referencedLines(referenced: readonly ReferencedItem[]): string[] {
  if (referenced.length === 0) return [];
  return [
    "Items the merge names but does not close (none was moved):",
    ...referenced.map((r) =>
      r.kind === "ambiguous"
        ? `- ${r.key}: ambiguous, left for a person: ${r.reason}.`
        : `- ${r.key}: referenced, not delivered: ${r.reason}.`,
    ),
    "",
  ];
}

/** How the session ends the run, for each way it was started. */
function endingLines(s: Settled): string[] {
  const marker = s.marker === null ? "<marker>" : String(s.marker);
  const markerCommand = (verb: "done" | "failed") =>
    `bun --no-env-file --config="${BUNFIG}" "${MARKER}" ${verb} ${s.pr} --comment ${marker}`;
  const markerDone = markerCommand("done");
  const markerFailed = markerCommand("failed");
  switch (s.ending) {
    case "preview":
      return [
        "End: preview. Nothing was carried out and nothing is claimed: put the owed rows in the pull request's description (its `## Out-of-tree follow-ups` section for steps a person takes) so the post-merge run checks a list instead of rebuilding it.",
      ];
    case "done":
      return [
        "End: done.",
        `- Run by hand, with the marker this run claimed: ${markerDone}`,
        "- Started by the dispatcher (`main`'s release): record done with the `jig dispatch result` command your prompt names.",
      ];
    case "wait":
      return [
        `End: a wait, on ${s.because.join(", ")} (each settles by itself; the follow-up looks again later).`,
        `- Run by hand: report each pending arm and leave the marker open: it keeps the claim, and a done marker would hold against the later run. Once the arm can settle, run the follow-up again with this marker (${marker}) instead of claiming a new one, and end it as the settled ending says`,
        `- Started by the dispatcher (\`main\`'s release): report each pending arm, then record \`waits --until <when to look again> --reason pending --arm "<arm>"\` with the \`jig dispatch result\` command your prompt names, the time at most a day ahead and the arm in one line: ${pendingArm(s)}`,
      ];
    case "failed": {
      const unread = s.rows.some((r) => r.verdict === "unread");
      const why = unread
        ? "unread: nobody could tell whether the merge owes it"
        : "an item the merge names is ambiguous: its links disagree, and a person decides it";
      return [
        `End: failed, on ${s.because.join(", ")} (${why}).`,
        `- Run by hand: ${markerFailed}, and say what could not be read`,
        "- Started by the dispatcher (`main`'s release): record failed with the `jig dispatch result` command your prompt names",
      ];
    }
  }
}
