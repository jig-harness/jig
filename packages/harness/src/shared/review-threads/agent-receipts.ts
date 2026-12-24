/**
 * Which review comments an agent on this machine posted. An agent and the
 * person it works for can post under one login, so neither the login nor any
 * text in a comment tells whose it is: a person can type or copy every marker.
 *
 * The posting script therefore leaves a receipt on this machine: the node ID
 * GitHub gave the comment, and a digest of the text it stored. A comment
 * without one, or whose text has changed since, counts as a person's. So does
 * every comment on a machine that did not post it, which leaves the thread to
 * a person.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { failFrom } from "../../../../../plugin/shared/cli.ts";
import { errnoCode, swallow } from "../../../../../plugin/shared/errors.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { jigHome } from "../../../../../plugin/shared/jig-home.ts";

/** The commit that fixed a finding, and the test that failed before it. */
export interface FixProof {
  readonly commit: string;
  readonly test: string;
}

/** What an agent posted: a finding that opens a thread, an answer with its proof, or any other reply. */
export type AgentComment =
  | { readonly kind: "finding" }
  | ({ readonly kind: "answer" } & FixProof)
  | { readonly kind: "reply" };

const sha256 = (text: string): string =>
  createHash("sha256").update(text).digest("hex");

/** Line endings and the blank end of a comment carry no meaning. */
const textDigest = (body: string): string =>
  sha256(body.replace(/\r\n/g, "\n").trimEnd());

const folder = (): string => join(jigHome(), "agent-comments");
/** Hashed, because IDs that differ in letter case only share a file on some systems. */
const receiptPath = (commentId: string): string =>
  join(folder(), `${sha256(commentId)}.json`);

/** Leave the receipt for a comment GitHub just stored; `body` is the text it answered with. */
export function recordAgentComment(
  commentId: string,
  body: string,
  comment: AgentComment,
): void {
  mkdirSync(folder(), { recursive: true, mode: 0o700 });
  writeFileSync(
    receiptPath(commentId),
    `${JSON.stringify({ v: 1, comment: commentId, text: textDigest(body), ...comment })}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

function readReceipt(commentId: string): Record<string, unknown> | null {
  const path = receiptPath(commentId);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    failFrom(error, 1, `cannot read ${path}`);
  }
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : null;
  } catch (error) {
    swallow(error, "a receipt cut short proves nothing");
    return null;
  }
}

/** What an agent here posted as this comment, or null when none did or the text has changed. */
export function agentComment(
  commentId: string | null,
  body: string | null,
): AgentComment | null {
  if (commentId === null || body === null) return null;
  const receipt = readReceipt(commentId);
  if (
    receipt?.v !== 1 ||
    receipt.comment !== commentId ||
    receipt.text !== textDigest(body)
  )
    return null;
  const { kind, commit, test } = receipt;
  if (kind === "finding" || kind === "reply") return { kind };
  return kind === "answer" &&
    typeof commit === "string" &&
    typeof test === "string"
    ? { kind, commit, test }
    : null;
}
