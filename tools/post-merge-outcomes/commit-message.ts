import { parseLandingRepairOrigin } from "./repair-origin.ts";

export interface CommitMessage {
  subject: string;
  prNumber: string | null;
  commitType: string | undefined;
  revertedCommit: string | undefined;
  revertedPr: string | undefined;
  legacyRepairs: { key: string; value: string }[];
  origin: ReturnType<typeof parseLandingRepairOrigin>;
}

function prNumberOf(subject: string): string | null {
  const trailing = /\(#(\d+)\)\s*$/.exec(subject);
  if (trailing) return trailing[1] as string;
  const merged = /Merge pull request #(\d+)/.exec(subject);
  if (merged) return merged[1] as string;
  return null;
}

function commitTypeOf(subject: string): string | undefined {
  const match = /^([A-Za-z][A-Za-z0-9-]*)(?:\([^)]*\))?!?:\s/.exec(subject);
  return match ? (match[1] as string).toLowerCase() : undefined;
}

export function readMessage(subject: string, text: string): CommitMessage {
  const revertedCommit = /This reverts commit ([0-9a-fA-F]{7,64})/.exec(
    text,
  )?.[1];
  // Whitespace after the key can cross lines. Indentation before it cannot
  // consume a run of blank lines again at each successive line start.
  const revertedPr = /(?:^|\n)[^\S\n]*Reverts?:?\s*(?:pr)?#(\d+)/i.exec(
    text,
  )?.[1];
  const legacyRepairs = [
    ...text.matchAll(
      /^[^\S\r\n\u2028\u2029]*(Repairs|Repair-For):[ \t]*(?:\r?\n[ \t]+)?(\S*)/gim,
    ),
  ].map(([, key = "", value = ""]) => ({ key, value }));
  return {
    subject,
    prNumber: prNumberOf(subject),
    commitType: commitTypeOf(subject),
    revertedCommit: revertedCommit?.toLowerCase(),
    revertedPr: revertedPr ? `pr#${revertedPr}` : undefined,
    legacyRepairs,
    origin: parseLandingRepairOrigin(text),
  };
}
