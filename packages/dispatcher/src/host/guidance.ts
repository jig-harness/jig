// Scope: the extra guidance a Hub worker gets, chosen by its model family and
// stage. Only a harness that can add it to its system prompt gets guidance;
// the launch records the digest of the text so a trial can compare it.
import { createHash } from "node:crypto";
import {
  CLAUDE_CODE_RUNTIME,
  CODEX_RUNTIME,
} from "../../../../plugin/shared/agent-harness/port.ts";
import { familyOfModel } from "../../../../plugin/shared/model-families.ts";
import { readHostLocalFile } from "../../../../plugin/shared/host-local-file.ts";
import { workflowPushMissingFromFile } from "../publisher/workflow-right.ts";
import { launchSelection } from "./attempt-route.ts";
import type {
  GuidanceConfig,
  HostConfig,
  Runner,
  RunnerStage,
} from "./config.ts";
import { ProgramFailed } from "./process.ts";
import type { Seat } from "./seats.ts";

/** The same bound as a brief profile (`worker-profiles.ts`). */
const MAX_GUIDANCE_BYTES = 64 * 1024;

export interface BriefGuidance {
  readonly text: string;
  readonly digest: string;
}

const DIGEST = "sha256:";

/** Whether a runner's harness can add guidance to the system prompt. */
function guidanceSupported({ kind }: Pick<Runner, "kind">): boolean {
  return kind !== "opencode" && kind !== "antigravity";
}

/** The model's family alias among the runtimes whose families Jig knows. */
const familyAlias = (model: string): string | undefined =>
  familyOfModel(CLAUDE_CODE_RUNTIME, model)?.alias ??
  familyOfModel(CODEX_RUNTIME, model)?.alias;

/** The profile path chosen for a model and stage, or `undefined` for none. */
export function guidancePath(
  guidance: GuidanceConfig | undefined,
  runner: Pick<Runner, "kind" | "model">,
  stage: RunnerStage,
): string | undefined {
  if (guidance === undefined || !guidanceSupported(runner)) return undefined;
  const family = familyAlias(runner.model);
  const byStage = guidance.stages[stage];
  if (typeof byStage === "string") return byStage;
  if (
    byStage !== undefined &&
    family !== undefined &&
    Object.hasOwn(byStage, family)
  )
    return byStage[family];
  return family === undefined ? undefined : guidance.families[family];
}

export function digestOf(text: string): string {
  return `${DIGEST}${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** The guidance text for a launch, or why it cannot be read. */
export function readGuidance(
  guidance: GuidanceConfig | undefined,
  runner: Pick<Runner, "kind" | "model">,
  stage: RunnerStage,
):
  | { readonly ok: true; readonly value: BriefGuidance | undefined }
  | { readonly ok: false; readonly reason: string } {
  const file = guidancePath(guidance, runner, stage);
  if (file === undefined) return { ok: true, value: undefined };
  const read = readHostLocalFile(file, {
    maxBytes: MAX_GUIDANCE_BYTES,
    strict: true,
  });
  if (!read.ok)
    return {
      ok: false,
      reason: `the brief guidance cannot be read: ${read.failure.reason}`,
    };
  if (read.value === null)
    return { ok: false, reason: `the brief guidance does not exist: ${file}` };
  const text = read.value.text.trimEnd();
  if (text.trim() === "")
    return { ok: false, reason: `the brief guidance is empty: ${file}` };
  if (text.includes("\0"))
    return {
      ok: false,
      reason: `the brief guidance holds a NUL byte: ${file}`,
    };
  // Codex takes the text JSON-encoded in one argument, and escaping can make
  // it several times longer than the file: bound what the argument holds.
  if (Buffer.byteLength(JSON.stringify(text), "utf8") > MAX_GUIDANCE_BYTES)
    return {
      ok: false,
      reason: `the brief guidance is longer than ${MAX_GUIDANCE_BYTES} bytes once escaped: ${file}`,
    };
  return { ok: true, value: { text, digest: digestOf(text) } };
}

/** What a launch records and gives its harness: the selection names the
 * digest of the guidance text the harness gets. Refuses a launch whose
 * guidance cannot be read. */
export function launchGuidance(
  config: HostConfig,
  seat: Seat,
  repo: string,
  signIn: Readonly<Record<string, string>>,
): {
  readonly selection: () => ReturnType<typeof launchSelection>;
  readonly env: Readonly<Record<string, string>>;
} {
  const read = readGuidance(config.guidance, seat.runner(), seat.route.stage);
  if (!read.ok) throw new ProgramFailed(read.reason);
  return {
    selection: () => launchSelection(seat, signIn, read.value?.digest),
    env: {
      ...(workflowPushMissingFromFile(config.publisherFile, repo)
        ? { JIG_NO_WORKFLOW_PUSH: "1" }
        : {}),
      // Empty clears any value the harness would inherit from this process.
      JIG_BRIEF_GUIDANCE: read.value?.text ?? "",
    },
  };
}
