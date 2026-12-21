// Scope: `jig clients` command line: `update`, `rollback`, `prune`, `status`,
// `install-timer`, `uninstall-timer`. Refuses under `JIG_MANAGED_WORKER` so an
// isolated agent can never alter installed client binaries or host timers.
import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";
import { MANAGED_MARK } from "../agent-env.ts";
import { type Place, readInstalled } from "../installed.ts";
import { jigHome } from "../record.ts";
import {
  EXIT,
  exitCodeOf,
  guidance,
  ok,
  type Outcome,
  refuse,
  type Refusal,
} from "../refusal.ts";
import { TOOL_IDS, type ToolId } from "../tools.ts";
import { clientsTimerStatus, manageClientsTimer } from "./timer.ts";
import { clientsDir } from "./types.ts";
import {
  pruneClientVersions,
  readClientReport,
  rollbackClient,
  updateClients,
} from "./update.ts";

const USAGE = [
  "usage: jig clients <subcommand> [options]",
  "",
  "Subcommands:",
  "  update [--tool <id>] [--version <ver>] [--force] [--prune-days <N>] [--scheduled] [--json]",
  "  rollback <tool> [--to <version>] [--json]",
  "  prune [--tool <id>] [--days <N>] [--json]",
  "  status [--json]",
  "  install-timer [--hour <0-23> | --every-minutes <N>] [--prune-days <N>] [--yes]",
  "  uninstall-timer [--yes]",
].join("\n");

function refused(r: Refusal): number {
  process.stderr.write(guidance(r));
  return exitCodeOf(r.code);
}

function parseTool(raw: string | undefined): Outcome<ToolId> {
  if (raw !== undefined && (TOOL_IDS as readonly string[]).includes(raw))
    return ok(raw as ToolId);
  return refuse(
    "invalid-request",
    `tool must be one of: ${TOOL_IDS.join(", ")}`,
  );
}

function parseWhole(
  raw: string | undefined,
  name: string,
  min: number,
  max: number,
): Outcome<number | undefined> {
  if (raw === undefined) return ok(undefined);
  if (!/^\d+$/.test(raw))
    return refuse("invalid-request", `${name} must be a whole number`);
  const n = Number(raw);
  if (n < min || n > max)
    return refuse(
      "invalid-request",
      `${name} must be between ${min} and ${max}`,
    );
  return ok(n);
}

interface ParsedUpdateArgs {
  readonly tools?: readonly ToolId[] | undefined;
  readonly requestedVersion?: string | undefined;
  readonly pruneDays?: number | undefined;
  readonly force: boolean;
  readonly scheduled: boolean;
  readonly json: boolean;
}

function parseUpdateArgs(args: readonly string[]): Outcome<ParsedUpdateArgs> {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        tool: { type: "string" },
        version: { type: "string" },
        "prune-days": { type: "string" },
        force: { type: "boolean", default: false },
        scheduled: { type: "boolean", default: false },
        json: { type: "boolean", default: false },
      },
    }).values;
  } catch (error) {
    return refuse(
      "invalid-request",
      error instanceof Error ? error.message : "invalid arguments",
    );
  }
  let tools: readonly ToolId[] | undefined;
  if (typeof values.tool === "string") {
    const t = parseTool(values.tool);
    if (!t.ok) return t;
    tools = [t.value];
  }
  const pruneDays = parseWhole(
    typeof values["prune-days"] === "string" ? values["prune-days"] : undefined,
    "--prune-days",
    0,
    3650,
  );
  if (!pruneDays.ok) return pruneDays;
  return ok({
    tools,
    requestedVersion:
      typeof values.version === "string" ? values.version : undefined,
    pruneDays: pruneDays.value,
    force: values.force === true,
    scheduled: values.scheduled === true,
    json: values.json === true,
  });
}

/**
 * The place as the timer's run reads it. A scheduler starts the run in the
 * home directory, which holds the installation, and an installation below the
 * caller's directory is refused: there it could be a checkout's own.
 */
function scheduledPlace(home: string, place: Place): Place {
  const cwd = clientsDir(home);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return { ...place, caller: { ...place.caller, cwd } };
}

async function handleUpdate(
  args: readonly string[],
  home: string,
  place: Place,
): Promise<number> {
  const parsed = parseUpdateArgs(args);
  if (!parsed.ok) return refused(parsed);
  const res = await updateClients({
    home,
    place: parsed.value.scheduled ? scheduledPlace(home, place) : place,
    tools: parsed.value.tools,
    requestedVersion: parsed.value.requestedVersion,
    force: parsed.value.force,
    pruneDays: parsed.value.pruneDays,
    env: process.env,
  });
  if (!res.ok) return refused(res);
  if (parsed.value.json) {
    console.log(JSON.stringify(res.value, null, 2));
  } else {
    for (const r of res.value.results)
      console.log(
        `${r.tool}: ${r.status}${r.version ? ` (${r.version})` : ""} — ${r.reason}`,
      );
    for (const p of res.value.pruned)
      console.log(`pruned ${p.tool} ${p.version} (${p.dir})`);
  }
  const anyRefused = res.value.results.some((r) => r.status === "refused");
  return anyRefused && !parsed.value.scheduled ? EXIT.refused : EXIT.done;
}

async function handleRollback(
  args: readonly string[],
  home: string,
  place: Place,
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        to: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return refused(
      refuse(
        "invalid-request",
        error instanceof Error ? error.message : "invalid arguments",
      ),
    );
  }
  const tool = parseTool(parsed.positionals[0]);
  if (!tool.ok) return refused(tool);
  const res = await rollbackClient({
    home,
    place,
    tool: tool.value,
    targetVersion:
      typeof parsed.values.to === "string" ? parsed.values.to : undefined,
  });
  if (!res.ok) return refused(res);
  if (parsed.values.json === true)
    console.log(JSON.stringify(res.value, null, 2));
  else
    console.log(
      `${res.value.tool}: rolled back to ${res.value.version} (${res.value.program})`,
    );
  return EXIT.done;
}

async function handlePrune(
  args: readonly string[],
  home: string,
  place: Place,
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        tool: { type: "string" },
        days: { type: "string" },
        json: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return refused(
      refuse(
        "invalid-request",
        error instanceof Error ? error.message : "invalid arguments",
      ),
    );
  }
  let tools: readonly ToolId[] | undefined;
  if (typeof parsed.values.tool === "string") {
    const t = parseTool(parsed.values.tool);
    if (!t.ok) return refused(t);
    tools = [t.value];
  }
  const days = parseWhole(
    typeof parsed.values.days === "string" ? parsed.values.days : undefined,
    "--days",
    0,
    3650,
  );
  if (!days.ok) return refused(days);
  const res = await pruneClientVersions(home, place, {
    tools,
    pruneDays: days.value,
  });
  if (!res.ok) return refused(res);
  if (parsed.values.json === true)
    console.log(JSON.stringify({ pruned: res.value }, null, 2));
  else if (res.value.length === 0) console.log("nothing to prune");
  else
    for (const p of res.value)
      console.log(`pruned ${p.tool} ${p.version} (${p.dir})`);
  return EXIT.done;
}

async function handleStatus(
  args: readonly string[],
  home: string,
  place: Place,
): Promise<number> {
  const json = args.includes("--json");
  if (args.some((a) => a !== "--json"))
    return refused(
      refuse("invalid-request", "usage: jig clients status [--json]"),
    );
  const report = readClientReport(home, place);
  if (!report.ok) return refused(report);
  const timer = await clientsTimerStatus(home);
  const payload = { ...report.value, timer };
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    for (const t of report.value.tools) {
      const ref =
        t.refused === undefined
          ? ""
          : ` | refused ${t.refused.version} (${t.refused.check}: ${t.refused.reason})`;
      console.log(
        `${t.tool}: active=${t.activeVersion ?? "unversioned"} rollback=${t.rollbackVersion ?? "none"} kept=[${t.keptVersions.join(",")}]${ref}`,
      );
    }
    console.log(
      `timer: ${timer.installed ? `installed (${timer.schedule ?? "scheduled"})` : "not installed"}`,
    );
  }
  return EXIT.done;
}

async function handleTimer(
  remove: boolean,
  args: readonly string[],
  home: string,
  place: Place,
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        hour: { type: "string" },
        "every-minutes": { type: "string" },
        "prune-days": { type: "string" },
        yes: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    return refused(
      refuse(
        "invalid-request",
        error instanceof Error ? error.message : "invalid arguments",
      ),
    );
  }
  const hour = parseWhole(
    typeof parsed.values.hour === "string" ? parsed.values.hour : undefined,
    "--hour",
    0,
    23,
  );
  if (!hour.ok) return refused(hour);
  const everyMinutes = parseWhole(
    typeof parsed.values["every-minutes"] === "string"
      ? parsed.values["every-minutes"]
      : undefined,
    "--every-minutes",
    5,
    1440,
  );
  if (!everyMinutes.ok) return refused(everyMinutes);
  const pruneDays = parseWhole(
    typeof parsed.values["prune-days"] === "string"
      ? parsed.values["prune-days"]
      : undefined,
    "--prune-days",
    0,
    3650,
  );
  if (!pruneDays.ok) return refused(pruneDays);
  const installed = readInstalled(place);
  if (!installed.ok) return refused(installed);
  const out = await manageClientsTimer({
    home,
    program: installed.value.record.harness.path,
    hour: hour.value,
    everyMinutes: everyMinutes.value,
    pruneDays: pruneDays.value,
    remove,
    confirm: parsed.values.yes === true,
  });
  if (!out.ok) return refused(out);
  console.log(out.value);
  return EXIT.done;
}

export async function runClientsCommand(
  args: readonly string[],
  place: Place,
): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker updates no agent clients"),
    );
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(USAGE);
    return EXIT.done;
  }
  const home = jigHome(process.env.JIG_HOME);
  switch (sub) {
    case "update":
      return handleUpdate(rest, home, place);
    case "rollback":
      return handleRollback(rest, home, place);
    case "prune":
      return handlePrune(rest, home, place);
    case "status":
      return handleStatus(rest, home, place);
    case "install-timer":
      return handleTimer(false, rest, home, place);
    case "uninstall-timer":
      return handleTimer(true, rest, home, place);
    default:
      return refused(
        refuse(
          "invalid-request",
          `unknown clients subcommand: ${sub}\n${USAGE}`,
        ),
      );
  }
}
