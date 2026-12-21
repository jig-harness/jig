// Keeps a private, non-publishable copy after the worker's processes have ended.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { swallow } from "../../../plugin/shared/errors.ts";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  keepsWorkerFileDecision,
  workerFileSchemas,
} from "@jig/protocol/worker-file-schemas";
import { GOOGLE_TOKENS } from "./antigravity.ts";
import {
  ARTIFACT_BYTES,
  type Collected,
  isDiscarded,
  type Secret,
} from "./artifacts.ts";
import { digestOf } from "./digest.ts";
import { signInsOf } from "./isolation.ts";
import { ORDER_KINDS } from "./orders.ts";
import { fileBelow, removeAttemptDirectory } from "./paths.ts";
import type { Order } from "./protocol.ts";
import type { Prepared, Session } from "./prepare.ts";
import { errorName, ok, type Refusal, refuse } from "./refusal.ts";
import {
  type Proposal,
  type ResultField,
  RESULT_BYTES,
  RESULT_FILE,
  RESULT_SCHEMA,
  resultEnvelope,
} from "./result.ts";
import { fields, parseJson } from "./shape.ts";

type StructuredKind = keyof typeof workerFileSchemas;
type Decision =
  | { kind: StructuredKind; value: unknown }
  | { kind: "patch"; digest: string };

export interface RefusedHandIn {
  readonly envelope: Readonly<Record<string, unknown>>;
  readonly decisions: readonly Decision[];
}

/** Reads paths for inspection even when another field in the envelope is invalid. */
function listedIn(envelope: RefusedHandIn["envelope"]) {
  const { artifacts } = envelope;
  return Array.isArray(artifacts) ? artifacts.slice(0, 32) : [];
}

function decisionOf(kind: unknown, bytes: Buffer): Decision | undefined {
  if (kind === "patch") return { kind, digest: digestOf(bytes) };
  if (typeof kind !== "string" || !Object.hasOwn(workerFileSchemas, kind))
    return undefined;
  try {
    return {
      kind: kind as StructuredKind,
      value: JSON.parse(bytes.toString("utf8")),
    };
  } catch (error) {
    swallow(
      error,
      "an unreadable JSON artifact has no decisions to carry forward",
    );
    return undefined;
  }
}

function saveFiles(
  outputDir: string,
  directory: string,
  secrets: readonly Secret[],
) {
  const result = fileBelow(outputDir, RESULT_FILE, "the agent's result", {
    most: RESULT_BYTES,
  });
  const decisions: Decision[] = [];
  if (!result.ok) return ok({ envelope: {}, decisions });
  const signIn = () =>
    refuse("internal-defect", "the refused hand-in held the agent's sign-in");
  if (isDiscarded(outputDir, result.value, secrets)) return signIn();
  writeFileSync(join(directory, RESULT_FILE), result.value, { mode: 0o600 });
  const parsed = parseJson(result.value.toString("utf8"), fields, "result");
  const envelope = parsed.ok ? parsed.value : {};
  for (const [index, artifact] of listedIn(envelope).entries()) {
    const entry = fields(artifact, "artifact");
    if (!entry.ok || typeof entry.value.relativePath !== "string") continue;
    const { kind, relativePath } = entry.value;
    const file = fileBelow(outputDir, relativePath, "a refused file", {
      most: ARTIFACT_BYTES,
    });
    if (!file.ok) continue;
    if (isDiscarded(outputDir, file.value, secrets)) return signIn();
    const decision = decisionOf(kind, file.value);
    if (decision) decisions.push(decision);
    writeFileSync(
      join(directory, `${index + 1}-${decision?.kind ?? "artifact"}`),
      file.value,
      { mode: 0o600 },
    );
  }
  return ok({ envelope, decisions });
}

function keepsResultField(
  field: ResultField,
  before: unknown,
  after: unknown,
): boolean {
  const valid = (value: unknown) =>
    resultEnvelope(JSON.stringify({ schema: RESULT_SCHEMA, [field]: value }))
      .ok;
  if (before === undefined) return true;
  if (valid(before)) return isDeepStrictEqual(before, after);
  if (!Array.isArray(before)) return true;
  return before
    .slice(0, 200)
    .every(
      (entry, index) =>
        !valid([entry]) ||
        (Array.isArray(after) && isDeepStrictEqual(entry, after[index])),
    );
}

/** Reject a format correction that also changes a readable proposal decision. */
export function correctionProblem(
  orderKind: Order["kind"],
  original: RefusedHandIn,
  proposal: Proposal,
  made: Collected,
): Refusal | undefined {
  const changed = (field: string) =>
    refuse(
      "proposal-mismatch",
      `the correction changed a readable decision in ${field}`,
    );
  const { fields, artifacts } = ORDER_KINDS[orderKind];
  for (const field of Object.keys(fields) as ResultField[]) {
    if (!keepsResultField(field, original.envelope[field], proposal[field]))
      return changed(field);
  }
  if (
    made.contents.some(({ kind }) => kind === "tracker-update") &&
    !original.decisions.some(({ kind }) => kind === "tracker-update")
  )
    return changed("tracker-update");
  for (const decision of original.decisions) {
    if (!artifacts[decision.kind]) continue;
    const kept =
      decision.kind === "patch"
        ? made.refs.some(
            ({ kind, digest }) =>
              kind === "patch" && digest === decision.digest,
          )
        : keepsWorkerFileDecision(
            decision.kind,
            decision.value,
            made.contents.find(({ kind }) => kind === decision.kind)?.value,
          );
    if (!kept) return changed(decision.kind);
  }
  return undefined;
}

export function keepRefusedHandIn(
  { outputDir, tool }: Pick<Prepared, "outputDir" | "tool">,
  session: Pick<Session, "attemptsDir" | "say">,
  refusal: Refusal,
  extraSecrets: readonly string[],
) {
  const root = join(dirname(session.attemptsDir), "refused-handins");
  const secrets = [
    ...signInsOf(tool.id, process.env),
    ...extraSecrets,
    ...(tool.id === "antigravity" ? GOOGLE_TOKENS : []),
  ];
  let kept: string | undefined;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    kept = mkdtempSync(join(root, "handin-"));
    writeFileSync(join(kept, "reason.txt"), `${refusal.reason}\n`, {
      mode: 0o600,
    });
    const copied = saveFiles(outputDir, kept, secrets);
    if (!copied.ok) removeAttemptDirectory(kept);
    else
      session.say(
        `refused hand-in saved at ${kept}; numbered files follow the result's artifact list`,
      );
    return copied;
  } catch (error) {
    if (kept) removeAttemptDirectory(kept);
    return refuse(
      "internal-defect",
      `the refused hand-in could not be saved (${errorName(error)})`,
    );
  }
}
