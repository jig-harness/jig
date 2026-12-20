// Scope: the settings files an agent tool adds variables from. The tool gives
// them to everything it starts, after the proof was made with the person's own
// environment, so one that could lead gh, git or the skills to another
// repository refuses the run.
import { readFileSync } from "node:fs";
import {
  errorName,
  type Outcome,
  ok,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { type Fields, fields, parseJson } from "../shape.ts";

/** What names a repository, an API or a tree, which GitHub identity gh and the skills use, and what says where git and Jig keep their own settings. */
const LEADS_ELSEWHERE =
  /^(?:GH_(?:REPO|HOST|CONFIG_DIR|TOKEN|ENTERPRISE_TOKEN)|GITHUB_(?:TOKEN|ENTERPRISE_TOKEN)|(?:GIT|JIG|DRIVE_PR)_.*|HOME|USERPROFILE|XDG_CONFIG_HOME)$/i;

const unverified = (problem: string): Refusal =>
  refuse("authority-unverified", problem);

/** The settings in `file`, none when it does not exist. */
function settingsIn(file: string): Outcome<Fields> {
  let body: string;
  try {
    body = readFileSync(file, "utf8");
  } catch (error) {
    const name = errorName(error);
    return name === "ENOENT" || name === "ENOTDIR"
      ? ok({})
      : unverified(`${file} cannot be read (${name})`);
  }
  const read = parseJson(body, fields, "settings");
  return read.ok ? ok(read.value) : unverified(`${file} cannot be read`);
}

/** Why one of `files` could lead the run away from what was proven, or nothing when none does. */
export function settingsProblem(files: readonly string[]): Refusal | undefined {
  for (const file of files) {
    const settings = settingsIn(file);
    if (!settings.ok) return settings;
    const { env } = settings.value;
    if (env === undefined) continue;
    const variables = fields(env, "env");
    if (!variables.ok) return unverified(`the env of ${file} is not readable`);
    const name = Object.keys(variables.value).find((key) =>
      LEADS_ELSEWHERE.test(key),
    );
    if (name !== undefined)
      return unverified(
        `${file} sets ${name}, which could lead the run to a repository that is not proven; take it out of that file`,
      );
  }
  return undefined;
}
