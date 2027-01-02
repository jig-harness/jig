// Scope: finding a skill's script by name and running it in this process. It
// guards nothing: `command.ts` installs the publication guard first.
import { mainExit } from "../../../../plugin/shared/cli.ts";
import { ok, type Outcome, refuse } from "../refusal.ts";
import type { Script, Scripts } from "./script.ts";
import "./self.ts";

/** Each skill's table, loaded when one of its scripts is asked for. */
const SKILLS: Readonly<Record<string, () => Promise<Scripts>>> = {
  "change-areas": async () =>
    (await import("./change-areas/scripts.ts")).SCRIPTS,
  changelog: async () => (await import("./changelog/scripts.ts")).SCRIPTS,
  "do-item": async () => (await import("./do-item/lib/table.ts")).DO_ITEM,
  "drive-pr": async () => (await import("./drive-pr/lib/table.ts")).DRIVE_PR,
  "fix-ci": async () => (await import("./fix-ci/scripts.ts")).SCRIPTS,
  followup: async () => (await import("./followup/lib/table.ts")).FOLLOWUP,
  reflect: async () => (await import("./reflect/scripts.ts")).SCRIPTS,
  "resolve-conflicts": async () =>
    (await import("./resolve-conflicts/scripts.ts")).SCRIPTS,
  "resolve-review-comments": async () =>
    (await import("./resolve-review-comments/scripts.ts")).SCRIPTS,
  review: async () => ({
    ...(await import("./review/scripts.ts")).SCRIPTS,
    ...(await import("./base-snapshot.ts")).SCRIPTS,
  }),
  "review-reflections": async () =>
    (await import("./review-reflections/scripts.ts")).SCRIPTS,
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

export const USAGE =
  "usage: jig skill [--cwd <directory>] <skill> <script> [arguments...]";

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
      `${USAGE}; the skills are ${names(SKILLS)}`,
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

/** Every script there is, as `<skill>.<script>`. It loads every table, so only Jig's own build asks. */
export async function everyScript(): Promise<readonly string[]> {
  const named = Object.entries(SKILLS).map(async ([skill, table]) =>
    Object.keys(await table()).map((script) => `${skill}.${script}`),
  );
  return (await Promise.all(named)).flat().sort();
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
