// Scope: what the supervisor may learn about a fault no caller sees. It names
// the kind of a thrown error and never repeats its message, because the message
// of a transport or a driver can quote a credential or a payload. A refused
// source binding adds the registry's reason, scrubbed and cut short.
import { safeToken, scrub } from "../core/redact.ts";
import type { InventoryScope } from "../storage/source-model.ts";
import type { ReadOutcome } from "./read.ts";

export interface IntakeDefect {
  /** The step that failed: keeping a delivery, telling the work partition,
   * reading a source, refreshing a target or verifying a source binding. */
  readonly stage:
    | "delivery"
    | "drain"
    | "read"
    | "refresh"
    | "repair"
    | "scope";
  readonly partition: string;
  /** The requested item key or inventory scope, taken from the read itself. */
  readonly target?: string | InventoryScope;
  /** The closed code of a refusal, or the kind of error that was thrown. */
  readonly cause: string;
}

export type OnDefect = (defect: IntakeDefect) => void;

/** An unusable answer is diagnosed by its failure code and requested target. */
export function reportReadFailure(
  onDefect: OnDefect | undefined,
  partition: string,
  target: NonNullable<IntakeDefect["target"]>,
  { code, cause }: Extract<ReadOutcome<unknown>, { ok: false }>["failure"],
): void {
  if (code === "invalid-reply" || code === "incomplete-read")
    onDefect?.({ stage: "read", partition, target, cause: code });
  else if (cause !== undefined) onDefect?.({ stage: "read", partition, cause });
}

/** The kind of a thrown value: its class, with its code when it has one. */
export function faultKind(error: unknown): string {
  if (!(error instanceof Error)) return "not-an-error";
  const code = "code" in error ? error.code : undefined;
  return [error.name, code]
    .flatMap((part) =>
      typeof part === "string" ? (safeToken(part) ?? []) : [],
    )
    .join(" ");
}

/** A refusal with its reason, which is prose and may quote what it refused. */
export function refusalCause(code: string, reason: string): string {
  return `${code}: ${scrub(reason)}`.slice(0, 256);
}
