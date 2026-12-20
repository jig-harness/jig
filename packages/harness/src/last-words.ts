// Scope: one line about an agent that ended: how, at what cost, which files it
// left and what it said last, so that a person can tell from the log why a
// run proposed nothing. The words are the agent's own: they are bounded, kept
// on one line and passed on without its sign-in.
import { readdirSync } from "node:fs";
import type { AgentEnd } from "./agent.ts";
import { errorName } from "./refusal.ts";
import { type Fields, fields, parseJson } from "./shape.ts";
import type { ToolId } from "./tools.ts";

const MOST_WORDS = 1_000;
const MOST_FILES = 400;

/** The result a tool printed as its last line, or nothing when that is no such line. */
function resultLine(stdout: string): Fields {
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  const line = parseJson(last, fields, "line");
  return line.ok && line.value.type === "result" ? line.value : {};
}

function filesIn(outputDir: string): string {
  try {
    return readdirSync(outputDir).sort().join(", ") || "nothing";
  } catch (error) {
    return `nothing that can be read (${errorName(error)})`;
  }
}

/** What the tool reports of the run, each part only when it is there. */
function facts(line: Fields): string {
  const number = (name: string, show: (value: number) => string): string[] => {
    const value = line[name];
    return typeof value === "number" ? [show(value)] : [];
  };
  const denied = Array.isArray(line.permission_denials)
    ? line.permission_denials.length
    : 0;
  const all = [
    ...(typeof line.subtype === "string" ? [line.subtype] : []),
    ...number("num_turns", (turns) => `${turns} turns`),
    ...number("duration_ms", (ms) => `${Math.round(ms / 1_000)} s`),
    ...number("total_cost_usd", (usd) => `$${usd.toFixed(2)}`),
    ...(denied > 0 ? [`${denied} denied`] : []),
  ];
  return all.length === 0 ? "" : `(${all.join(", ").slice(0, 200)})`;
}

export function lastWords(
  tool: ToolId,
  end: AgentEnd,
  outputDir: string,
  /** Values that must reach no log. */
  secrets: readonly string[],
): string {
  // Taken out before anything is cut, so that no part of one is left.
  const safe = (text: string): string =>
    secrets
      .reduce((said, one) => said.replaceAll(one, "[sign-in]"), text)
      .replace(/\s+/g, " ")
      .replace(/\p{C}/gu, "")
      .trim();
  const line = resultLine(end.stdout);
  const words = safe(
    typeof line.result === "string" ? line.result : end.stdout,
  ).slice(-MOST_WORDS);
  return [
    `${tool} ended with ${end.signal ?? `exit code ${end.code}`} ${safe(facts(line))}`.trimEnd(),
    `it left ${safe(filesIn(outputDir)).slice(0, MOST_FILES)}`,
    words === "" ? "it said nothing" : `its last words: "${words}"`,
  ].join("; ");
}
