/**
 * Synthetic cases shared by the demonstrations and the tests: one small
 * unified diff and the head text it reads, and a raw case record built to a
 * known shape. Nothing here observes a line.
 */
export const REPO = "example/orders";
export const ORDER_PATH = "src/orders.ts";
export const MERGED_AT = "2026-11-02T10:00:00Z";
export const DESCRIPTION_AT = "2026-11-02T09:00:00Z";
export const REVIEW_AT = "2026-11-02T09:30:00Z";
export const FROZEN_AT = "2026-11-02T11:00:00Z";
export const COMPARED_AT = "2026-11-02T12:00:00Z";
export const LATER_AT = "2026-11-03T09:00:00Z";
export const EVIDENCE = "src/orders.ts:2";

export function headFor(number = 1): string {
  return number.toString(16).padStart(40, "0");
}

export function caseIdFor(number = 1): string {
  return `${REPO}#${number}`;
}

export function diffOf(added = 3): string {
  const lines = [
    "diff --git a/src/orders.ts b/src/orders.ts",
    "--- a/src/orders.ts",
    "+++ b/src/orders.ts",
    `@@ -1,2 +1,${added + 2} @@`,
    " export function total(items: number[]) {",
  ];
  for (let index = 0; index < added; index++) {
    lines.push(`+  const step${index} = ${index};`);
  }
  lines.push("   return items.reduce((sum, n) => sum + n, 0);");
  return `${lines.join("\n")}\n`;
}

export function contextOf(added = 3): string {
  const lines = ["export function total(items: number[]) {"];
  for (let index = 0; index < added; index++) {
    lines.push(`  const step${index} = ${index};`);
  }
  lines.push("  return items.reduce((sum, n) => sum + n, 0);");
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

export interface RawCaseSpec {
  number: number;
  added: number;
  description?: string;
  descriptions?: { head: string; at: string; text: string }[];
  reviews?: { head: string; at: string; body: string }[];
  issue?: { text: string; acceptanceCriteria: string[] } | null;
  delegatedMerge?: boolean | null;
  known?: boolean;
}

export function rawCaseOf(spec: RawCaseSpec): Record<string, unknown> {
  const head = headFor(spec.number);
  const description = spec.description ?? "Adds an empty-cart guard.";
  const descriptions = spec.descriptions ?? [
    { head, at: DESCRIPTION_AT, text: description },
  ];
  const reviews = spec.reviews ?? [
    { head, at: REVIEW_AT, body: "Looks right." },
  ];
  const issue =
    spec.issue === undefined
      ? {
          text: "Empty orders should not count as one.",
          acceptanceCriteria: ["An empty order returns zero."],
        }
      : spec.issue;
  return {
    repo: REPO,
    number: spec.number,
    head,
    base: "0".repeat(40),
    mergedAt: MERGED_AT,
    closedAt: null,
    delegatedMerge:
      spec.delegatedMerge === undefined ? true : spec.delegatedMerge,
    known: spec.known === true,
    diff: diffOf(spec.added),
    descriptions,
    reviews,
    context: [{ path: ORDER_PATH, text: contextOf(spec.added) }],
    issue,
  };
}
