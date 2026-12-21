// Keeps a private, non-publishable copy after the worker's processes have ended.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GOOGLE_TOKENS } from "./antigravity.ts";
import { ARTIFACT_BYTES, isDiscarded, type Secret } from "./artifacts.ts";
import { signInsOf } from "./isolation.ts";
import { fileBelow, removeAttemptDirectory } from "./paths.ts";
import type { Prepared, Session } from "./prepare.ts";
import { errorName, type Refusal } from "./refusal.ts";
import { RESULT_BYTES, RESULT_FILE, resultEnvelope } from "./result.ts";

function saveFiles(
  outputDir: string,
  directory: string,
  secrets: readonly Secret[],
): boolean {
  const envelope = fileBelow(outputDir, RESULT_FILE, "the agent's result", {
    most: RESULT_BYTES,
  });
  if (!envelope.ok) return true;
  if (isDiscarded(outputDir, envelope.value, secrets)) return false;
  writeFileSync(join(directory, RESULT_FILE), envelope.value, { mode: 0o600 });
  const result = resultEnvelope(envelope.value.toString("utf8"));
  if (!result.ok) return true;
  for (const [index, artifact] of (result.value.artifacts ?? []).entries()) {
    const file = fileBelow(outputDir, artifact.relativePath, "a refused file", {
      most: ARTIFACT_BYTES,
    });
    if (!file.ok) continue;
    if (isDiscarded(outputDir, file.value, secrets)) return false;
    writeFileSync(
      join(directory, `${index + 1}-${artifact.kind}`),
      file.value,
      { mode: 0o600 },
    );
  }
  return true;
}

export function keepRefusedHandIn(
  { outputDir, tool }: Pick<Prepared, "outputDir" | "tool">,
  session: Pick<Session, "attemptsDir" | "say">,
  refusal: Refusal,
  extraSecrets: readonly string[],
): boolean {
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
    if (!saveFiles(outputDir, kept, secrets)) {
      removeAttemptDirectory(kept);
      return false;
    }
    session.say(
      `refused hand-in saved at ${kept}; numbered files follow the result's artifact list`,
    );
  } catch (error) {
    if (kept) removeAttemptDirectory(kept);
    session.say(`the refused hand-in could not be saved (${errorName(error)})`);
  }
  return true;
}
