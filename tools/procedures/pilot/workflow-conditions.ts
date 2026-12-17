/**
 * Reads the conditions a GitHub Actions job or step runs under, as far as
 * they decide whether a suite runs for a change. Only the few forms named
 * here are understood. Any other text is kept as it stands and settles
 * nothing: guessing at one would turn a suite that runs into one that does
 * not, or the other way round.
 */

/** One thing that has to hold. A condition is all of its parts together. */
export type Condition =
  /** The change affects this area, by the word of the job `from`. */
  | { kind: "area"; area: string; from: string }
  /** The run was started by this event. */
  | { kind: "event"; event: string }
  /** The job's matrix leg has this value under this key. */
  | { kind: "leg"; key: string; value: string }
  /** The pull request does not carry this label, the workflow's hold. */
  | { kind: "not-held"; label: string }
  /** The run was not started by another label than this one, which only mirrors an earlier run. */
  | { kind: "not-mirrored"; label: string }
  /** Switched off. */
  | { kind: "never" }
  /** Anything else, as it is written. */
  | { kind: "unknown"; text: string };

export interface Conditions {
  all: Condition[];
  /** Whether a needed job that was skipped leaves this one to run: GitHub skips a dependent job unless its condition asks about the run's state. */
  outlasts: boolean;
}

/** The most text of a condition that is kept. */
const MOST_TEXT = 200;

/** A condition as one short text, for the evidence. */
export function conditionText(condition: Condition): string {
  switch (condition.kind) {
    case "area":
      return `area:${condition.area}`;
    case "event":
      return `event:${condition.event}`;
    case "leg":
      return `leg:${condition.key}=${condition.value}`;
    case "not-held":
    case "not-mirrored":
      return `${condition.kind}:${condition.label}`;
    case "never":
      return "never";
    case "unknown":
      return `unknown:${
        condition.text.length > MOST_TEXT
          ? `${condition.text.slice(0, MOST_TEXT)} (cut, ${condition.text.length} characters)`
          : condition.text
      }`;
  }
}

/** How deep in parentheses and whether in a quoted text a scan is. */
interface Scan {
  depth: number;
  quoted: boolean;
}

/** Move `scan` past the character `c`; answers whether `c` stands outside every quote and parenthesis. */
function step(scan: Scan, c: string): boolean {
  if (c === "'") scan.quoted = !scan.quoted;
  else if (scan.quoted) return false;
  else if (c === "(") scan.depth++;
  else if (c === ")") scan.depth--;
  else return scan.depth === 0;
  return false;
}

/** `text` split at each `&&` that stands outside quotes and parentheses; whole when an `||` does too. */
function conjuncts(text: string): string[] {
  const scan: Scan = { depth: 0, quoted: false };
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (!step(scan, text.charAt(i))) continue;
    if (text.startsWith("||", i)) return [text];
    if (!text.startsWith("&&", i)) continue;
    parts.push(text.slice(from, i).trim());
    from = i + 2;
  }
  return [...parts, text.slice(from).trim()];
}

const LABEL = String.raw`github\.event\.label\.name`;

/** The understood forms, each with what it says. */
const FORMS: [RegExp, (value: string, more: string) => Condition][] = [
  [
    /^contains\(\s*needs\.([\w-]+)\.outputs\.areas\s*,\s*'"([^'"]+)"'\s*\)$/,
    (from, area) => ({ kind: "area", area, from }),
  ],
  [
    /^github\.event_name\s*==\s*'([^']+)'$/,
    (event) => ({ kind: "event", event }),
  ],
  [
    /^matrix\.([\w-]+)\s*==\s*'([^']*)'$/,
    (key, value) => ({ kind: "leg", key, value }),
  ],
  [
    /^!\s*contains\(\s*github\.event\.pull_request\.labels\.\*\.name\s*,\s*'([^']+)'\s*\)$/,
    (label) => ({ kind: "not-held", label }),
  ],
  [
    new RegExp(
      `^!\\s*\\(\\s*${LABEL}\\s*&&\\s*${LABEL}\\s*!=\\s*'([^']+)'\\s*\\)$`,
    ),
    (label) => ({ kind: "not-mirrored", label }),
  ],
  [/^(false)$/, () => ({ kind: "never" })],
];

/** The parts that hold in every ordinary run, and whether each asks about the run's state. */
const ALWAYS = new Map([
  ["", false],
  ["true", false],
  ["success()", false],
  ["always()", true],
  ["!cancelled()", true],
]);

/** Whether a condition of a known form means here what the form says. */
export type Trust = (condition: Condition) => boolean;

function readPart(text: string, isTrusted: Trust): Condition {
  for (const [form, read] of FORMS) {
    const found = form.exec(text);
    if (found === null) continue;
    const condition = read(found[1] ?? "", found[2] ?? "");
    if (isTrusted(condition)) return condition;
  }
  return { kind: "unknown", text };
}

/** What the `if` of a job or step says. GitHub takes it with or without the `${{ }}` around all of it. A condition that is not trusted is kept as text. */
export function readConditions(
  value: unknown,
  isTrusted: Trust = () => true,
): Conditions {
  const text = value === undefined ? "" : String(value).trim();
  const inner = /^\$\{\{([\s\S]*)\}\}$/.exec(text)?.[1]?.trim() ?? text;
  // Two expressions in one text are joined as text, which no form here is.
  const parts = inner.includes("${{") ? [text] : conjuncts(inner);
  return {
    all: parts
      .filter((part) => !ALWAYS.has(part))
      .map((part) => readPart(part, isTrusted)),
    outlasts: parts.some(
      (part) =>
        ALWAYS.get(part) === true ||
        /\b(?:failure|cancelled|always)\(\)/.test(part),
    ),
  };
}
