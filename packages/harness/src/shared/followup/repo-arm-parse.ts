/**
 * The repository's own follow-up arms as `followup.arms[]` of
 * `.config/jig.yaml` declares them, checked: one repository's obligations
 * after a merge, each settled by an instructions file, a check command or a
 * skill. The follow-up skill runs them.
 */
import { posix } from "node:path";
import { isMapping } from "../../../../../plugin/shared/config-layers.ts";
import { sourceIn } from "../../../../../plugin/shared/consumer.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { ARM_IDS, isArmId } from "./arms.ts";

/** The forms an arm's work may take, as the configuration names them. */
export const REPO_ARM_FORMS = [
  "instructions",
  "check_command",
  "skill",
] as const;

/** Every key an arm may hold. */
const ARM_KEYS: readonly string[] = ["id", "title", "when", ...REPO_ARM_FORMS];

/** An arm's id: lowercase words joined by hyphens, like the core arms'. */
export const REPO_ARM_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** A skill's slash command: a slash, the skill's name (with its plugin's), and any arguments. */
export const REPO_ARM_SKILL_PATTERN =
  /^\/[A-Za-z0-9][A-Za-z0-9._:-]*(?:\s+\S.*)?$/;

export const FIELD = "followup.arms";

/** One repository arm, checked. */
export interface RepoArm {
  id: string;
  /** What the report calls it; the id when the configuration names no title. */
  title: string;
  /** The change areas it applies to; null for every merge. */
  when: string[] | null;
  /** The instructions file's path from the repository root. */
  instructions: string | null;
  checkCommand: string | null;
  skill: string | null;
}

type Invalid = Outcome<never, "config-invalid">;

export function invalid(
  values: Record<string, unknown>,
  reason: string,
): Invalid {
  return failed("config-invalid", `${reason}: ${sourceIn(values, FIELD)}`);
}

/** A nonempty string, or why the field is refused. */
function text(raw: unknown, label: string): Outcome<string | null, "invalid"> {
  if (raw === undefined || raw === null) return ok(null);
  return typeof raw === "string" && raw.trim() !== ""
    ? ok(raw.trim())
    : failed("invalid", `${label} must be nonempty text`);
}

/** The instructions path, relative and inside the repository, or why it is refused. */
function instructionsPath(
  raw: unknown,
  label: string,
): Outcome<string | null, "invalid"> {
  const read = text(raw, label);
  if (!read.ok || read.value === null) return read;
  const path = posix.normalize(read.value.replace(/\\/g, "/"));
  return path.startsWith("/") || path === ".." || path.startsWith("../")
    ? failed(
        "invalid",
        `${label} must be a path inside the repository, from its root`,
      )
    : ok(path.replace(/^\.\//, ""));
}

function whenOf(
  raw: unknown,
  label: string,
): Outcome<string[] | null, "invalid"> {
  if (raw === undefined || raw === null) return ok(null);
  const valid =
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((a) => typeof a === "string" && a.trim() !== "");
  return valid
    ? ok(raw.map((a: string) => a.trim()))
    : failed(
        "invalid",
        `${label} must be a nonempty list of change areas (leave it out for every merge)`,
      );
}

/** Why `entry`'s keys are refused: one no arm holds, which is no form an arm can take. */
function unknownKey(
  entry: Record<string, unknown>,
  label: string,
): string | null {
  const key = Object.keys(entry).find((k) => !ARM_KEYS.includes(k));
  return key === undefined
    ? null
    : `${label} has ${key}, which is no field of an arm (${ARM_KEYS.join(", ")}): an arm runs an instructions file, a check command or a skill`;
}

/** Why the arm's forms do not combine; null when they do. */
function formsProblem(arm: RepoArm, label: string): string | null {
  const forms = [arm.instructions, arm.checkCommand, arm.skill].filter(
    (f) => f !== null,
  );
  if (forms.length === 0)
    return `${label} names nothing to run: give it instructions, a check_command or a skill`;
  if (arm.skill !== null && forms.length > 1)
    return `${label}: a skill arm stands alone; only instructions and a check_command combine`;
  if (arm.skill !== null && !REPO_ARM_SKILL_PATTERN.test(arm.skill))
    return `${label}.skill must be a skill's slash command, such as /team:verify`;
  return null;
}

/** One entry of `followup.arms`, checked; the ids already taken refuse a repeat. */
function readArm(
  entry: unknown,
  index: number,
  taken: ReadonlySet<string>,
): Outcome<RepoArm, "invalid"> {
  const at = `${FIELD}[${index}]`;
  if (!isMapping(entry)) return failed("invalid", `${at} must be a mapping`);
  const problem = unknownKey(entry, at) ?? idProblem(entry.id, at, taken);
  if (problem !== null) return failed("invalid", problem);
  const label = `${at} (${String(entry.id)})`;
  const arm = armOf(entry, String(entry.id), label);
  if (!arm.ok) return arm;
  const forms = formsProblem(arm.value, label);
  return forms === null ? arm : failed("invalid", forms);
}

/** Why `id` cannot name an arm at `at`; null when it can. */
function idProblem(
  id: unknown,
  at: string,
  taken: ReadonlySet<string>,
): string | null {
  if (typeof id !== "string" || !REPO_ARM_ID_PATTERN.test(id))
    return `${at}.id must be lowercase words joined by hyphens, such as website`;
  if (isArmId(id))
    return `${at} (${id}) collides with the core arm ${id}: give it an id of its own (core arms: ${ARM_IDS.join(", ")})`;
  return taken.has(id) ? `${FIELD} names ${id} twice` : null;
}

/** The arm `entry` declares under `id`, each field checked; `label` names it in a refusal. */
function armOf(
  entry: Record<string, unknown>,
  id: string,
  label: string,
): Outcome<RepoArm, "invalid"> {
  const title = text(entry.title, `${label}.title`);
  if (!title.ok) return title;
  const when = whenOf(entry.when, `${label}.when`);
  if (!when.ok) return when;
  const instructions = instructionsPath(
    entry.instructions,
    `${label}.instructions`,
  );
  if (!instructions.ok) return instructions;
  const checkCommand = text(entry.check_command, `${label}.check_command`);
  if (!checkCommand.ok) return checkCommand;
  const skill = text(entry.skill, `${label}.skill`);
  if (!skill.ok) return skill;
  return ok({
    id,
    title: title.value ?? id,
    when: when.value,
    instructions: instructions.value,
    checkCommand: checkCommand.value,
    skill: skill.value,
  });
}

/** `followup.arms` of merged configuration `values`, checked. */
export function parseRepoArms(
  values: Record<string, unknown>,
  raw: unknown,
): Outcome<RepoArm[], "config-invalid"> {
  if (raw === undefined || raw === null) return ok([]);
  if (!Array.isArray(raw))
    return invalid(values, `${FIELD} must be a list of arms`);
  const arms: RepoArm[] = [];
  const taken = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const read = readArm(entry, index, taken);
    if (!read.ok) return invalid(values, read.failure.reason);
    arms.push(read.value);
    taken.add(read.value.id);
  }
  return ok(arms);
}
