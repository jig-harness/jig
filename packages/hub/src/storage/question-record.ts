// Scope: whether a question that an agent returned as its result is one the Hub
// can put to a person. The contract states its shape; this adds the retained
// rules of `parked-decision/v1`, the size, and that what a person reads is what
// the text says.
import { createHash } from "node:crypto";
import type { ParkedDecision } from "@jig/protocol/contract";
import { questionProblems } from "../../../../plugin/shared/decisions/question.ts";
import { canonicalJson } from "./records.ts";

/** How an attempt ended that asked a person. It cost no try. */
export const ASKED = "asked";

export const questionFits = (question: ParkedDecision): boolean =>
  questionProblems(question).length === 0;

/** What a person's answer names, so that it fits only the text they read. */
export const questionDigest = (question: ParkedDecision): string =>
  `sha256:${createHash("sha256").update(canonicalJson(question)).digest("hex")}`;

/** The short digest that a decision card carries beside the question. */
export const framingDigest = (question: ParkedDecision): string =>
  createHash("sha256")
    .update(`framing:${canonicalJson(question)}`)
    .digest("hex")
    .slice(0, 12);
