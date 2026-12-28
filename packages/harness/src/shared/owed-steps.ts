/**
 * The steps a pull request still owes outside its code, read from the
 * `## Out-of-tree follow-ups` section of its description, which `do-item`
 * and `work-batch` write on every pull request they open: a list of the
 * steps a person takes after (or before) the merge, or an explicit "None".
 *
 * Within the section, each list item is a step. A checked box (`- [x]`) is
 * a step done; an unchecked box or a plain item is a step still owed. An
 * item that says "None" is no step, nor is a box with no text (a template's
 * placeholder). A plain item nested under another is the step's detail, not
 * a step; a box at any depth is one. The section ends at the next heading
 * of its level or above. Fenced code and HTML comments are never read, so a
 * description that quotes the heading in a code block owes nothing by it.
 *
 * The repository's manual-operations label (`issue_tracker.labels.manual_ops`)
 * names a pull request that owes such a step; its name is read here too.
 */
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import {
  BOX,
  BREAK,
  HEADING_LINE,
  indentOf,
  ITEM,
  markdownTextLines,
} from "../../../../plugin/shared/markdown-text.ts";
import { parseTrackerLabels } from "../../../../plugin/shared/tracker-labels.ts";
import { MAX_LABEL } from "../../../../plugin/shared/pr-labels/projection.ts";
import { failureText } from "./failure-text.ts";

/** The section's heading text, compared without case. */
const HEADING = "out-of-tree follow-ups";

/** The steps one description's section lists: those still owed and those done. */
export interface OwedSteps {
  open: number;
  done: number;
}

const SETEXT = /^ {0,3}(=+|-+)\s*$/;

/** Whether an item's text says there is nothing to do: "None" or "N/A", however emphasised, alone or with a colon or parenthesis after it; a sentence that begins with the word is a step. */
function saysNone(text: string): boolean {
  return /^(?:none|n\/a)(?:[_*~]*(?:\s*[:(–—]|\s+-\s).*)?$/i.test(
    text.replace(/^[\s_*~]+/, "").replace(/[\s_*~.!]+$/, ""),
  );
}

/** A heading's level and text, without case; `null` for a line that is no heading. */
function headingOf(line: string): { level: number; text: string } | null {
  const heading = HEADING_LINE.exec(line);
  if (heading === null) return null;
  return {
    level: heading[1]?.length ?? 0,
    text: (heading[2] ?? "").trim().toLowerCase(),
  };
}

/** A setext heading's level and text, the line before its underline; `null` when `line` underlines nothing. */
function setextOf(
  line: string,
  before: string | undefined,
): { level: number; text: string } | null {
  const underline = SETEXT.exec(line);
  if (underline === null || before === undefined) return null;
  if (before.trim() === "" || ITEM.test(before) || HEADING_LINE.test(before))
    return null;
  return {
    level: underline[1]?.startsWith("=") ? 1 : 2,
    text: before.trim().toLowerCase(),
  };
}

/** The lines of each out-of-tree section of a description, read outside code and comments. */
function sections(body: string): string[][] {
  const found: string[][] = [];
  let current: string[] | null = null;
  const lines = markdownTextLines(body);
  for (const [i, line] of lines.entries()) {
    const setext = setextOf(line, lines[i - 1]);
    // The underlined line was read as the section's text: it is the heading.
    if (setext !== null) current?.pop();
    const heading = setext ?? headingOf(line);
    if (heading === null) current?.push(line);
    else if (heading.level === 2 && heading.text === HEADING) {
      current = [];
      found.push(current);
    } else if (heading.level <= 2) current = null;
  }
  return found;
}

/** The text of a list item without its checkbox, and whether the box is open, checked or absent; `null` for a line that is no item or a thematic break. */
function itemText(
  line: string,
): { text: string; kind: "open" | "done" | "plain" } | null {
  const item = ITEM.exec(line);
  if (item === null || BREAK.test(line)) return null;
  const box = BOX.exec(item[2] ?? "");
  if (box === null) return { text: (item[2] ?? "").trim(), kind: "plain" };
  return {
    text: (box[2] ?? "").trim(),
    kind: box[1] === " " ? "open" : "done",
  };
}

/** One list item of a section: its indent, and whether it is an open box, a checked one or a plain item; `null` for a line that is no step. */
function itemOf(
  line: string,
): { indent: number; kind: "open" | "done" | "plain" } | null {
  const item = itemText(line);
  if (item === null || item.text === "" || saysNone(item.text)) return null;
  return { indent: indentOf(line), kind: item.kind };
}

/** One step a description's out-of-tree section lists, in the words written. */
export interface OutOfTreeStep {
  text: string;
  done: boolean;
}

/**
 * What a description's out-of-tree sections say: whether it has one at all
 * (`declared`), and each step it lists. A declared section with no step
 * (only "None", or nothing) says nothing is owed; a description with no
 * section says nothing either way.
 */
export interface OutOfTreeSection {
  declared: boolean;
  steps: OutOfTreeStep[];
}

/** The steps of a description's out-of-tree sections, each with its text; none when it has no such section. */
export function outOfTreeSteps(body: string): OutOfTreeSection {
  const found = sections(body);
  const steps: OutOfTreeStep[] = [];
  for (const lines of found) {
    // The first step's indent is the steps' own; a plain item deeper than it, and any continuation line, is a step's detail.
    const first = steps.length;
    let top: number | null = null;
    for (const l of lines) {
      const item = itemOf(l);
      const detail = (): void => {
        const text = (
          item === null ? l.trim() : (itemText(l)?.text ?? "")
        ).replace(/^\s+/, "");
        const last = steps[steps.length - 1];
        if (text !== "" && steps.length > first && last)
          last.text = `${last.text} ${text}`;
      };
      if (item === null) {
        detail();
        continue;
      }
      top ??= item.indent;
      const text = itemText(l)?.text ?? "";
      if (item.kind === "done") steps.push({ text, done: true });
      else if (item.kind === "open" || item.indent <= top)
        steps.push({ text, done: false });
      else detail();
    }
  }
  return { declared: found.length > 0, steps };
}

/** The steps a description's out-of-tree section lists; none when it has no such section. */
export function owedSteps(body: string): OwedSteps {
  const steps: OwedSteps = { open: 0, done: 0 };
  for (const step of outOfTreeSteps(body).steps)
    if (step.done) steps.done += 1;
    else steps.open += 1;
  return steps;
}

/** Whether a description owes a step; `null` when the description was not read. */
export function owesSteps(body: string | undefined): boolean | null {
  return body === undefined ? null : owedSteps(body).open > 0;
}

/**
 * The repository's manual-operations label, from its configuration values;
 * `invalid` when its tracker labels do not read, or the name cannot be
 * written as one label: it holds a comma (the forge's label flags split on
 * it), is longer than the forge takes, or it is a label of the dispatcher's own (under the dispatch
 * prefix, `automation` or of the `automation:` family).
 */
export function manualOpsLabel(
  values: Record<string, unknown>,
  prefix: string,
): Outcome<string, "invalid"> {
  try {
    const name = parseTrackerLabels(values).manualOps;
    if (name.includes(","))
      return failed(
        "invalid",
        `issue_tracker.labels.manual_ops '${name}' holds a comma, which splits it into two labels`,
      );
    if (name.length > MAX_LABEL)
      return failed(
        "invalid",
        `issue_tracker.labels.manual_ops '${name}' is longer than the forge's ${MAX_LABEL} characters for a label`,
      );
    if (
      (prefix !== "" && name.startsWith(prefix)) ||
      name === "automation" ||
      name.startsWith("automation:")
    )
      return failed(
        "invalid",
        `issue_tracker.labels.manual_ops '${name}' is a label the dispatcher keeps itself (under '${prefix}', or automation)`,
      );
    return ok(name);
  } catch (error) {
    return failed("invalid", failureText(error), error);
  }
}
