// Scope: whether a question that an agent returned as its result is one the Hub
// can put to a person. The contract states its shape; this adds the retained
// rules of `parked-decision/v1`, the size, and that what a person reads is what
// the text says.
import { createHash } from "node:crypto";
import type { ParkedDecision } from "@jig/protocol/contract";
import {
  checkParkedDecision,
  DECISION_BYTE_LIMIT,
} from "../../../../plugin/shared/decisions/park.ts";
import { canonicalJson } from "./records.ts";

/** Control characters, except a tab or a line break, and every character that
 * changes the order or hides a part of the text around it. */
const MISLEADING =
  /[^\P{Cc}\t\n]|[\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;

function misleads(value: unknown): boolean {
  if (typeof value === "string") return MISLEADING.test(value);
  return (
    typeof value === "object" &&
    value !== null &&
    Object.values(value).some(misleads)
  );
}

export const questionFits = (question: ParkedDecision): boolean =>
  Buffer.byteLength(JSON.stringify(question), "utf8") <= DECISION_BYTE_LIMIT &&
  !misleads(question) &&
  checkParkedDecision(question, question.class).length === 0;

/** What a person's answer names, so that it fits only the text they read. */
export const questionDigest = (question: ParkedDecision): string =>
  `sha256:${createHash("sha256").update(canonicalJson(question)).digest("hex")}`;

/** The short digest that a decision card carries beside the question. */
export const framingDigest = (question: ParkedDecision): string =>
  createHash("sha256")
    .update(`framing:${canonicalJson(question)}`)
    .digest("hex")
    .slice(0, 12);
