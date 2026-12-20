// Scope: one line about an agent that ended, with run metadata and a fixed
// diagnostic for its final output. Agent-authored text can contain private
// data or credentials in any representation.
import { readdirSync } from "node:fs";
import type { AgentEnd } from "./agent.ts";
import { type Fields, fields, parseJson } from "./shape.ts";
import type { ToolId } from "./tools.ts";

/** The result a tool printed as its last line, or nothing when that is no such line. */
function resultLine(stdout: string): Fields {
  const last = stdout.trimEnd().split("\n").at(-1) ?? "";
  const line = parseJson(last, fields, "line");
  return line.ok && line.value.type === "result" ? line.value : {};
}

function filesIn(outputDir: string): string {
  try {
    return `${readdirSync(outputDir).length} output entries`;
  } catch {
    return "unreadable output directory";
  }
}

/** What Codex did, counted from the events it printed; it names neither a cost nor a time. */
function codexFacts(stdout: string): string {
  const done = stdout.split("\n").flatMap((text) => {
    const line = parseJson(text, fields, "line");
    if (!line.ok || line.value.type !== "item.completed") return [];
    const item = fields(line.value.item, "item");
    return item.ok ? [item.value.type] : [];
  });
  const count = (type: string): number =>
    done.filter((one) => one === type).length;
  return `(${count("command_execution")} commands, ${count("file_change")} file changes)`;
}

/** What the tool reports of the run, each part only when it is there. */
function facts(line: Fields): string {
  const number = (name: string, show: (value: number) => string): string[] => {
    const value = line[name];
    return typeof value === "number" && Number.isFinite(value)
      ? [show(value)]
      : [];
  };
  const denied = Array.isArray(line.permission_denials)
    ? line.permission_denials.length
    : 0;
  const all = [
    ...(line.subtype === "success" ? ["success"] : []),
    ...number("num_turns", (turns) => `${turns} turns`),
    ...number("duration_ms", (ms) => `${Math.round(ms / 1_000)} s`),
    ...number("total_cost_usd", (usd) => `$${usd.toFixed(2)}`),
    ...(denied > 0 ? [`${denied} denied`] : []),
  ];
  return all.length === 0 ? "" : `(${all.join(", ")})`;
}

function finalOutput(text: string): string {
  if (/please run \/login\b/i.test(text)) return "sign-in required";
  return text.trim() === "" ? "no final text" : "agent returned final text";
}

export function lastWords(
  tool: ToolId,
  end: AgentEnd,
  outputDir: string,
): string {
  const line = resultLine(end.stdout);
  const words = typeof line.result === "string" ? line.result : end.stdout;
  return [
    `${tool} ended with ${end.signal ?? `exit code ${end.code}`} ${tool === "codex" ? codexFacts(end.stdout) : facts(line)}`.trimEnd(),
    filesIn(outputDir),
    finalOutput(words),
  ].join("; ");
}
