// Scope: finding a skill's script by name and running it in this process. It
// guards nothing: `command.ts` installs the publication guard first.
import { mainExit } from "../../../../plugin/shared/cli.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";
import type { Script, Scripts } from "./script.ts";
import "./self.ts";

/** Each skill's table, loaded when one of its scripts is asked for. */
const SKILLS: Readonly<Record<string, () => Promise<Scripts>>> = {
  "accept-epic": async () => (await import("./accept-epic/scripts.ts")).SCRIPTS,
  adr: async () => (await import("./adr/scripts.ts")).SCRIPTS,
  audit: async () => (await import("./audit/scripts.ts")).SCRIPTS,
  "code-stats": async () => (await import("./code-stats/scripts.ts")).SCRIPTS,
  decide: async () => (await import("./decide/scripts.ts")).SCRIPTS,
  descar: async () => (await import("./descar/scripts.ts")).SCRIPTS,
  "design-brief-builder": async () =>
    (await import("./design-brief-builder/scripts.ts")).SCRIPTS,
  docs: async () => (await import("./docs/scripts.ts")).SCRIPTS,
  explain: async () => (await import("./explain/scripts.ts")).SCRIPTS,
  "file-issue": async () => (await import("./file-issue/scripts.ts")).SCRIPTS,
  jig: async () => (await import("./jig/scripts.ts")).SCRIPTS,
  orchestrate: async () => (await import("./orchestrate/scripts.ts")).SCRIPTS,
  "plan-epic": async () => (await import("./plan-epic/scripts.ts")).SCRIPTS,
  priorities: async () => (await import("./priorities/scripts.ts")).SCRIPTS,
  "red-team": async () => (await import("./red-team/scripts.ts")).SCRIPTS,
  "work-batch": async () => (await import("./work-batch/scripts.ts")).SCRIPTS,
};

/** The names `table` holds, for the message that refuses another. */
const names = (table: object): string => Object.keys(table).sort().join(", ");

/** A script to run, with the arguments after its name. */
interface Call {
  readonly skill: string;
  readonly script: string;
  readonly load: Script;
  readonly args: readonly string[];
}

/** The script the arguments name, or why there is none. */
export async function scriptCall(
  args: readonly string[],
): Promise<Outcome<Call>> {
  const [skill = "", script = "", ...rest] = args;
  const table = Object.hasOwn(SKILLS, skill) ? SKILLS[skill] : undefined;
  if (table === undefined)
    return refuse(
      "invalid-request",
      `usage: jig skill <skill> <script> [arguments...]; the skills are ${names(SKILLS)}`,
    );
  const scripts = await table();
  const load = Object.hasOwn(scripts, script) ? scripts[script] : undefined;
  return load === undefined
    ? refuse(
        "invalid-request",
        `${skill} has no script of that name; it has ${names(scripts)}`,
      )
    : ok({ skill, script, load, args: rest });
}

/** Runs the script and returns its exit code. It reads its arguments where Bun puts them for a script of its own. */
export async function runScript(call: Call): Promise<number> {
  process.argv = [
    process.argv[0] ?? "",
    `${call.skill}/${call.script}`,
    ...call.args,
  ];
  const entry = await call.load();
  return typeof entry === "function"
    ? mainExit(call.script, entry)
    : mainExit(entry.label, entry.run);
}
