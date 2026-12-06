/** Bounded launch diagnostics captured before the OpenCode account's stores can be swept. */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type OpenCodeDiagnosticEvents,
  openCodeStopClass,
} from "../../shared/agent-harness/opencode-events.ts";
import { swallow } from "../../shared/errors.ts";
import { LAUNCH_RECORD_ID } from "../../shared/records/launch-claims.ts";
import { type Infer, matches, s } from "../../shared/shapes.ts";
import { readBoundedTail } from "../../skills/drive-pr/scripts/lib/quota/types.ts";
import { stateRoot } from "../receipts.ts";
import type { LaunchRecord } from "./launches.ts";
import { heldCredential } from "./provider-held.ts";
import type { Ran } from "./run-stage.ts";
import {
  redactDiagnosticText,
  runDir,
  writePrivate,
} from "./transcript-copy.ts";

const FILE = "opencode-diagnostic.json";
const FIELD_CHARS = 128;
const MESSAGE_CHARS = 512;
// Includes the worst-case JSON escaping of the bounded fields.
const MAX_BYTES = 8192;

const fieldText = s.nullable(s.string({ maxLength: FIELD_CHARS }));
const count = s.number({ minimum: 0 });
const diagnosticShape = s.object(
  {
    version: s.literal(1),
    record: s.string(),
    provider: fieldText,
    model: fieldText,
    sessionID: fieldText,
    steps: s.integer({ minimum: 0 }),
    tokens: s.nullable(
      s.object(
        {
          input: count,
          cache: s.object(
            { read: count, write: count },
            { additionalProperties: false },
          ),
          output: count,
          reasoning: count,
        },
        { additionalProperties: false },
      ),
    ),
    costUsd: s.nullable(count),
    code: s.nullable(s.integer()),
    signal: fieldText,
    stop: s.enum([
      "ok",
      "timeout",
      "failure",
      "rate-limited",
      "too-costly",
      "auth",
    ]),
    error: s.nullable(
      s.object(
        {
          name: fieldText,
          message: s.nullable(s.string({ maxLength: MESSAGE_CHARS })),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
);

export type OpenCodeDiagnostic = Infer<typeof diagnosticShape>;

export function writeOpenCodeDiagnostic(
  record: Pick<LaunchRecord, "id" | "token" | "vendor" | "provider">,
  ran: Pick<Ran, "model" | "code" | "signal" | "refusal">,
  events: OpenCodeDiagnosticEvents,
  root = stateRoot(),
): void {
  if (record.vendor !== "opencode" || !LAUNCH_RECORD_ID.test(record.id)) return;
  const credential = heldCredential(record.id);
  if (credential === null) return;
  const secrets = [credential, record.token]
    .filter((value) => value !== "")
    .sort((a, b) => b.length - a.length);
  const field = (text: string | null) =>
    redactDiagnosticText(text, secrets, FIELD_CHARS);
  try {
    const summary: OpenCodeDiagnostic = {
      version: 1,
      record: record.id,
      sessionID: field(events.sessionID),
      provider: field(record.provider?.provider ?? null),
      model: field(ran.model ?? null),
      steps: events.steps,
      tokens: events.tokens,
      costUsd: events.costUsd,
      code: ran.code,
      signal: field(ran.signal),
      stop: openCodeStopClass(ran.code, ran.refusal ?? null),
      error:
        events.error === null
          ? null
          : {
              name: field(events.error.name),
              message: redactDiagnosticText(
                events.error.message,
                secrets,
                MESSAGE_CHARS,
              ),
            },
    };
    if (!matches(diagnosticShape, summary)) {
      swallow(undefined, "the OpenCode launch diagnostic has invalid fields");
      return;
    }
    const body = `${JSON.stringify(summary)}\n`;
    if (
      secrets.some(
        (value) =>
          body.includes(value) ||
          body.includes(JSON.stringify(value).slice(1, -1)),
      )
    ) {
      swallow(
        undefined,
        "the OpenCode launch diagnostic still matches a held credential",
      );
      return;
    }
    const dir = runDir(root, record.id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivate(join(dir, FILE), body);
  } catch (error) {
    swallow(error, "the OpenCode launch diagnostic could not be kept");
  }
}

/** The path to a retained summary, for the operator's outcome log. */
export function openCodeDiagnosticPath(
  id: string,
  root = stateRoot(),
): string | null {
  if (!LAUNCH_RECORD_ID.test(id)) return null;
  const path = join(runDir(root, id), FILE);
  return existsSync(path) ? path : null;
}

export function readOpenCodeDiagnostic(
  id: string,
  root = stateRoot(),
): OpenCodeDiagnostic | null {
  const path = openCodeDiagnosticPath(id, root);
  if (path === null) return null;
  try {
    const value: unknown = JSON.parse(readBoundedTail(path, MAX_BYTES));
    if (matches(diagnosticShape, value) && value.record === id) return value;
    swallow(
      undefined,
      "the retained OpenCode diagnostic has invalid fields or launch ID",
    );
  } catch {
    // A parse error can quote the source. Keep its failure message fixed.
    swallow(undefined, "the OpenCode launch diagnostic could not be read");
  }
  return null;
}
