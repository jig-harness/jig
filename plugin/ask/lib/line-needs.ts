/** The newest tick's needs and queue for this repository, with the line's source recorded once. */
import { hiddenCardsFor } from "../../dispatch/lib/answered-holds.ts";
import { readLine } from "../../dispatch/lib/line-store.ts";
import type {
  LineNeed,
  LineQueued,
  LineSnapshot,
} from "../../dispatch/lib/dashboard-contract.ts";
import type { AskAnswer } from "./answer.ts";
import type { AskContext } from "./station.ts";

/** Each context's line, read once. */
const lines = new WeakMap<AskContext, LineSnapshot | null>();

function lineOf(ctx: AskContext): LineSnapshot | null {
  if (ctx.dispatcher === null) return null;
  if (lines.has(ctx)) return lines.get(ctx) ?? null;
  const line = readLine(ctx.dispatcher);
  ctx.reading.note(
    line.ok
      ? { record: "dispatch-tick-line", read: true, local: true }
      : {
          record: "dispatch-tick-line",
          read: false,
          local: true,
          detail: line.failure.reason,
        },
  );
  const value = line.ok ? line.value : null;
  lines.set(ctx, value);
  return value;
}

export function lineNeeds(ctx: AskContext): LineNeed[] {
  return (lineOf(ctx)?.needs ?? []).filter((n) => n.repo === ctx.address.repo);
}

/** The newest tick's queue entries for this repository. */
export function lineQueue(ctx: AskContext): LineQueued[] {
  return (lineOf(ctx)?.queue ?? []).filter((q) => q.repo === ctx.address.repo);
}

/** The newest tick's busy-holder need about this pull request: a checkout the runtime does not list holds its branch and is in use. */
export function busyHolderNeed(
  ctx: AskContext,
  pr: number,
): LineNeed | undefined {
  return lineNeeds(ctx).find(
    (n) =>
      n.cause === "busy-holder" && (n.pr === pr || n.target === `PR #${pr}`),
  );
}

/** What the newest tick's delegated merge policy, in shadow mode, recorded about this pull request: its verdicts, then the reads it failed. */
export function lineShadowMerges(
  ctx: AskContext,
  pr: number,
): NonNullable<AskAnswer["shadow"]> {
  const repo = ctx.address.repo.toLowerCase();
  const line = lineOf(ctx)?.repos.find((r) => r.slug?.toLowerCase() === repo);
  const entries = [
    ...(line?.shadowMerges ?? []).map((v) => ({ ...v, read: true })),
    ...(line?.failedReads ?? [])
      .filter((f) => f.shadow === true)
      .map((f) => ({ ...f, read: false })),
  ];
  return entries
    .filter((entry) => entry.pr === pr)
    .map(({ detail, read }) => ({ detail, read, local: true }));
}

/** Answered holds on this address from the same tick as its other readings. */
export function lineHiddenCards(ctx: AskContext) {
  return hiddenCardsFor(lineOf(ctx), ctx.address);
}
