// Scope: one line about an agent that ended, with run metadata and a fixed
// diagnostic for its final output. Agent-authored text can contain private
// data or credentials in any representation.
import { readdirSync } from "node:fs";
import type { AgentEnd } from "./agent.ts";
import { type Fields, fields, parseJson } from "./shape.ts";
import type { ToolId } from "./tools.ts";

/** The last result a tool printed, which other events may follow, or nothing. */
function resultLine(stdout: string): Fields {
  for (const text of stdout.split("\n").reverse()) {
    if (!text.includes('"result"')) continue;
    const line = parseJson(text, fields, "line");
    if (line.ok && line.value.type === "result") return line.value;
  }
  return {};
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

/** What OpenCode did, counted from the step_finish events it printed. */
function opencodeFacts(stdout: string): string {
  let steps = 0;
  let cost = 0;
  let hasCost = false;
  for (const text of stdout.split("\n")) {
    const line = parseJson(text, fields, "line");
    if (!line.ok || line.value.type !== "step_finish") continue;
    steps += 1;
    const part = fields(line.value.part, "part");
    if (
      part.ok &&
      typeof part.value.cost === "number" &&
      Number.isFinite(part.value.cost)
    ) {
      hasCost = true;
      cost += part.value.cost;
    }
  }
  const parts = [
    ...(steps > 0 ? [`${steps} steps`] : []),
    ...(hasCost ? [`$${cost.toFixed(2)}`] : []),
  ];
  return parts.length === 0 ? "" : `(${parts.join(", ")})`;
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
  const summary =
    tool === "codex"
      ? codexFacts(end.stdout)
      : tool === "opencode"
        ? opencodeFacts(end.stdout)
        : facts(line);
  return [
    `${tool} ended with ${end.signal ?? `exit code ${end.code}`} ${summary}`.trimEnd(),
    filesIn(outputDir),
    finalOutput(words),
  ].join("; ");
}
