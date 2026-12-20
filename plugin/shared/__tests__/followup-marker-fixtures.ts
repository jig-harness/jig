/**
 * Follow-up markers as a test builds and reads them: a person's run's marker
 * as the skill writes it, and a tick's marker in the form the frozen
 * dispatcher wrote, which the reader still weighs.
 */
import {
  type ClaimDraft,
  claimBody,
  readClaim,
} from "../../../packages/harness/src/shared/records/forge-claims.ts";
import {
  FOLLOWUP_CLAIM,
  FOLLOWUP_KEY,
  manualClaim,
  saysOf,
} from "../../../packages/harness/src/shared/records/followup-claims.ts";
import type { Writer } from "../records/writer.ts";

export interface MarkerPost {
  pr: number;
  writer: Writer;
  at?: string;
  host?: string;
  owner?: boolean;
}

/** A tick's claim as the dispatcher wrote it, with the answer once it ended. */
export function tickClaim(
  record: string,
  post: MarkerPost,
  outcome: "done" | "failed" | null = null,
): ClaimDraft {
  return {
    key: FOLLOWUP_KEY,
    writer: post.writer,
    ...(post.at === undefined ? {} : { at: post.at }),
    payload: {
      pr: post.pr,
      run: "tick",
      record,
      ...(post.host === undefined ? {} : { host: post.host }),
      ...(post.owner === undefined ? {} : { owner: post.owner }),
      ...(outcome === null ? {} : { outcome }),
    },
    text: `jig dispatch follow-up · record: ${record}${outcome === null ? "" : ` · outcome: ${outcome}`}`,
  };
}

export const tickMarker = (record: string, post: MarkerPost): string =>
  claimBody(FOLLOWUP_CLAIM, tickClaim(record, post));

export const manualMarker = (done: boolean, post: MarkerPost): string =>
  claimBody(FOLLOWUP_CLAIM, manualClaim(post.pr, post.writer, done));

/** What a marker's body says about its run on pull request `pr`, or why it does not read. */
export function markerRun(
  body: string,
  pr: number,
):
  | { kind: "tick"; record: string }
  | { kind: "manual"; done: boolean }
  | { kind: "unreadable"; reason: string } {
  const read = readClaim(FOLLOWUP_CLAIM, body, { repo: "", number: pr });
  if (read === null)
    return {
      kind: "unreadable",
      reason: "its body does not open with the marker",
    };
  if (!read.ok) return { kind: "unreadable", reason: read.failure.reason };
  const says = saysOf(read.value, pr);
  return says.run === "manual"
    ? { kind: "manual", done: says.ended }
    : { kind: "tick", record: String(says.record) };
}
