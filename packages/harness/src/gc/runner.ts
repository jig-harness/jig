import { randomUUID } from "node:crypto";
import { openReceipt, writeReceipt } from "./receipts.ts";
import {
  type Failure,
  failed,
  type Outcome,
} from "../../../../plugin/shared/outcome.ts";
import { isMapping } from "../../../../plugin/shared/config-layers.ts";
import { failureExit } from "../../../../plugin/shared/cli.ts";
import { failureFields } from "../../../../plugin/shared/errors.ts";
import { log } from "../../../../plugin/shared/log.ts";
import type {
  CollectionKind,
  KindFailure,
  Proof,
  Receipt,
  ReceiptLine,
  Resource,
} from "./types.ts";
import { currentIso } from "../../../../plugin/shared/time.ts";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
/** What a boundary records of what it caught: its message in the receipt, and its stack and causes on the error log, since a throw here is a defect (ADR-0012). */
function caught(error: unknown): string {
  log.error("gc caught a failure at its boundary", failureFields(error));
  return message(error);
}
function outcome(proof: Proof): ReceiptLine["outcome"] {
  if (proof.state === "dead") return "would-collect";
  return proof.state === "live" ? "refused" : proof.state;
}
/** Keep the first cause of a nonzero collection exit alongside the resource lines. */
function failCollection(
  receipt: Receipt,
  kind: CollectionKind,
  code: string,
  reason: string,
): void {
  receipt.exitStatus = 1;
  receipt.failure ??= {
    code,
    kind: kind.name,
    reason: `${kind.name}: ${reason}`,
  };
}
/** The proof gc relies on is conservative when the kind's proof throws. */
async function prove(
  kind: CollectionKind,
  resource: Resource,
  receipt: Receipt,
): Promise<Proof> {
  let proof: Proof;
  try {
    proof = await kind.prove(resource);
  } catch (error) {
    const reason = caught(error);
    failCollection(receipt, kind, "thrown", reason);
    return { state: "unverified", reason };
  }
  if (proof.failing)
    failCollection(receipt, kind, "proof-failed", proof.reason);
  return proof;
}
/** The kind's inventory; what it throws (a platform error or a defect) fails it the same way. */
async function inventory(kind: CollectionKind): Promise<Outcome<Resource[]>> {
  try {
    return await kind.inventory();
  } catch (error) {
    return failed("thrown", caught(error), error);
  }
}
function scope(kind: CollectionKind): { repository?: string } {
  return kind.repository ? { repository: kind.repository } : {};
}
/** `base`, overlaid with `overlay` where it sets any field. */
function mergedDetails(base: unknown, overlay: unknown): unknown {
  if (overlay === undefined) return base;
  return {
    ...(isMapping(base) ? base : {}),
    ...(isMapping(overlay) ? overlay : {}),
  };
}
function refuseReportOnly(line: ReceiptLine, proof: Proof): boolean {
  if (!proof.reportOnly) return false;
  line.outcome = "refused";
  line.proof = proof.reason;
  line.reason = proof.reportOnly;
  return true;
}
/** Collect a resource whose proof, rechecked under the kind's lock, still holds; the final proof when it no longer does and the resource stays. */
async function collectResource(
  kind: CollectionKind,
  resource: Resource,
  line: ReceiptLine,
  receipt: Receipt,
  persist: () => void,
): Promise<Proof | null> {
  return kind.exclusive(async () => {
    const final = await prove(kind, resource, receipt);
    line.reason = final.reason;
    line.outcome = outcome(final);
    const details = mergedDetails(resource.details, final.details);
    if (details !== undefined) line.details = details;
    if (final.state !== "dead" || refuseReportOnly(line, final)) return final;
    line.proof = final.reason;
    line.outcome = "unverified";
    line.reason = "collection started; completion not yet recorded";
    persist();
    const collected = await kind.collect(resource);
    const before = line.details;
    Object.assign(line, collected);
    const merged = mergedDetails(before, collected.details);
    if (merged !== undefined) line.details = merged;
    return null;
  });
}
async function evaluate(
  kind: CollectionKind,
  resource: Resource,
  receipt: Receipt,
  persist: () => void,
): Promise<void> {
  const proof = await prove(kind, resource, receipt);
  const line: ReceiptLine = {
    kind: kind.name,
    ...scope(kind),
    resource: resource.id,
    description: kind.describe(resource),
    outcome: outcome(proof),
    reason: proof.reason,
  };
  const details = mergedDetails(resource.details, proof.details);
  if (details !== undefined) line.details = details;
  if (resource.bytes !== undefined) line.bytes = resource.bytes;
  receipt.resources.push(line);
  const reportOnly = refuseReportOnly(line, proof);
  if (!receipt.collect) return;
  if (reportOnly || proof.state !== "dead") {
    await tidyResource(kind, resource, proof, line, receipt, persist);
    return;
  }
  let kept: Proof | null = null;
  try {
    kept = await collectResource(kind, resource, line, receipt, persist);
  } catch (error) {
    line.outcome = "failed";
    line.reason = caught(error);
  }
  // The proof under the lock kept the resource: it is maintained like any kept one.
  if (kept !== null)
    await tidyResource(kind, resource, kept, line, receipt, persist);
  if (line.outcome === "failed")
    failCollection(receipt, kind, "collection-failed", line.reason);
}
/** A kept resource's maintenance, recorded on its line; a failure fails the run. */
async function tidyResource(
  kind: CollectionKind,
  resource: Resource,
  proof: Proof,
  line: ReceiptLine,
  receipt: Receipt,
  persist: () => void,
): Promise<void> {
  const tidy = kind.tidy?.bind(kind);
  if (tidy === undefined) return;
  const before = line.details;
  try {
    const tidied = await kind.exclusive(async () => {
      // Recorded before anything is touched, as a collection's intent is.
      line.details = mergedDetails(before, {
        tidy: "started; completion not yet recorded",
      });
      persist();
      return tidy(resource, proof);
    });
    line.details = before;
    if (tidied === null) return;
    const merged = mergedDetails(before, tidied.details);
    if (merged !== undefined) line.details = merged;
    if (tidied.failure !== undefined)
      failCollection(receipt, kind, "tidy-failed", tidied.failure);
  } catch (error) {
    line.details = mergedDetails(before, { tidy: `failed: ${message(error)}` });
    failCollection(receipt, kind, "tidy-failed", caught(error));
  }
}
async function evaluateKind(
  kind: CollectionKind,
  receipt: Receipt,
  persist: () => void,
): Promise<void> {
  const listed = await inventory(kind);
  if (!listed.ok) {
    receipt.resources.push({
      kind: kind.name,
      ...scope(kind),
      resource: "*",
      description: "inventory",
      outcome: "unverified",
      reason: listed.failure.reason,
    });
    failCollection(receipt, kind, listed.failure.code, listed.failure.reason);
    return;
  }
  for (const resource of listed.value) {
    await evaluate(kind, resource, receipt, persist);
    persist();
  }
}
/** The exit of a command whose configuration gc refuses. */
const CONFIGURATION_EXIT = 2;
/**
 * The exit for a run-level gc failure: a
 * refused configuration exits 2 with its reason alone on standard error;
 * anything else exits 1 with its reason logged as an error (`failureExit`).
 */
export function stopped(failure: Failure): number {
  if (failure.code === "configuration") {
    console.error(failure.reason);
    return CONFIGURATION_EXIT;
  }
  return failureExit(failure);
}
function newReceipt(collect: boolean): Receipt {
  const startedAt = currentIso();
  const receipt: Receipt = {
    version: 1,
    runId: `${startedAt.replace(/:/g, "-")}-${process.pid}-${randomUUID()}`,
    startedAt,
    finishedAt: startedAt,
    collect,
    completed: false,
    kinds: [],
    resources: [],
    exitStatus: 0,
  };
  return receipt;
}
/**
 * The receipt of a run that planned no kind because of `failure`: it names
 * the failure, collected nothing and ended with `exitStatus`. It records
 * completion, since nothing was left in flight, so retention can expire it.
 */
export function recordFailedRun(
  failure: Failure,
  exitStatus: number,
  options: { collect: boolean; receiptRoot?: string },
): { receipt: Receipt; path: string } {
  const receipt = newReceipt(options.collect);
  receipt.completed = true;
  receipt.exitStatus = exitStatus;
  receipt.failure = { code: failure.code, reason: failure.reason };
  return { receipt, path: writeReceipt(receipt, options.receiptRoot) };
}
/**
 * Fails one kind after every kind ran: its entries are marked `failed`, the
 * run's failure and exit name it, and the other kinds keep what they did.
 */
function failKind(receipt: Receipt, { kind, failure }: KindFailure): void {
  const reason = `${kind}: ${failure.reason}`;
  let named = false;
  for (const entry of receipt.kinds)
    if (entry.name === kind) {
      entry.status = "failed";
      entry.reason = failure.reason;
      named = true;
    }
  if (!named)
    receipt.kinds.push({
      name: kind,
      declaration:
        "none: the plan names no repository for this kind (undeclared, disabled on the machine, or not selected by this run)",
      status: "failed",
      reason: failure.reason,
    });
  receipt.failure = { code: failure.code, reason, kind };
  receipt.exitStatus = stopped({ ...failure, reason });
}
/** A receipt exists before any action; each removal records intent and proof first. */
export async function runCollection(
  kinds: CollectionKind[],
  options: {
    collect: boolean;
    receiptRoot?: string;
    verify?: (receipt: Receipt) => KindFailure | null;
  },
): Promise<{ receipt: Receipt; path: string }> {
  const receipt = newReceipt(options.collect);
  receipt.kinds = kinds.map((kind) => ({
    name: kind.name,
    ...scope(kind),
    declaration: kind.declaration,
    status: "run" as const,
  }));
  const journal = openReceipt(receipt, options.receiptRoot);
  for (const [index, kind] of kinds.entries()) {
    await evaluateKind(kind, receipt, journal.update);
    const space = kind.summary?.();
    const record = receipt.kinds[index];
    if (space !== undefined && record !== undefined) record.space = space;
    journal.update();
  }
  const verdict = options.verify?.(receipt);
  if (verdict) failKind(receipt, verdict);
  receipt.completed = true;
  receipt.finishedAt = currentIso();
  journal.update();
  return { receipt, path: journal.path };
}
/** The prune plan or result and the space of a kept worktree's line, for the human report. */
function retainedLines(line: ReceiptLine): string[] {
  if (!isMapping(line.details)) return [];
  const out: string[] = [];
  const { prune, pruned, space } = line.details;
  if (isMapping(space))
    out.push(
      `  space: ${String(space.allocatedBytes)} bytes allocated, ${String(space.prunableBytes)} under rebuildable paths${space.partial === true ? " (partial)" : ""}`,
    );
  if (isMapping(pruned)) out.push(`  prune: ${String(pruned.reason)}`);
  else if (isMapping(prune) && Array.isArray(prune.targets))
    out.push(
      `  prune: ${typeof prune.protected === "string" ? `kept — ${prune.protected}` : "would remove"} ${prune.targets
        .filter(isMapping)
        .map((target) => `${String(target.path)} (${String(target.rule)})`)
        .join(", ")}`,
    );
  return out;
}
/** A kind's measured space, for the human report. */
function spaceLine(space: unknown): string[] {
  if (!isMapping(space)) return [];
  return [
    `  kept worktrees: ${String(space.worktrees)}, ${String(space.allocatedBytes)} bytes allocated (hard links counted once), ${String(space.sharedBytes)} shared by several links, ${String(space.reclaimableBytes)} pruning would free${typeof space.incomplete === "number" ? `; ${space.incomplete} not fully measured` : ""}`,
  ];
}
function familyLines(line: ReceiptLine): string[] {
  if (!isMapping(line.details)) return [];
  return ["retire", "keep"].flatMap((action) => {
    const entries =
      line.details && isMapping(line.details)
        ? line.details[action]
        : undefined;
    if (!Array.isArray(entries)) return [];
    return entries
      .filter(isMapping)
      .map(
        (entry) =>
          `  ${String(entry.id)}: ${action === "retire" ? "would retire" : "keep"} — ${String(entry.reason)}`,
      );
  });
}
/**
 * The workspace runtime a line's resource is managed by, when one is, and
 * whether its launches were guarded (`orca, unguarded`).
 */
function runtimeOf(line: ReceiptLine): string {
  if (
    !isMapping(line.details) ||
    typeof line.details.runtime !== "string" ||
    line.details.runtime === "none"
  )
    return "";
  const guard =
    typeof line.details.guard === "string" ? `, ${line.details.guard}` : "";
  return ` (${line.details.runtime}${guard})`;
}
/** The standing-claim note of a line, so the human report names a claim the proof's refusal does not. */
function claimNoteOf(line: ReceiptLine): string {
  return isMapping(line.details) && typeof line.details.claimNote === "string"
    ? `; ${line.details.claimNote}`
    : "";
}
export function formatReceipt(receipt: Receipt): string {
  const declarations = receipt.kinds.flatMap((kind) => [
    `${kind.name} ${kind.repository ?? "machine"}: declaration ${kind.declaration}${kind.status === "failed" ? ` — failed: ${kind.reason ?? "no reason recorded"}` : ""}`,
    ...spaceLine(kind.space),
  ]);
  const lines = receipt.resources.flatMap((line) => [
    `${line.kind} ${line.repository ?? "machine"} ${line.resource}${runtimeOf(line)}: ${line.outcome} — ${line.reason}${claimNoteOf(line)}${line.bytes === undefined ? "" : ` (${line.bytes} bytes)`}`,
    ...familyLines(line),
    ...retainedLines(line),
  ]);
  return [
    ...declarations,
    ...lines,
    ...(receipt.failure === undefined
      ? []
      : [`failure (${receipt.failure.code}): ${receipt.failure.reason}`]),
    `gc ${receipt.runId}: exit ${receipt.exitStatus}`,
  ].join("\n");
}
