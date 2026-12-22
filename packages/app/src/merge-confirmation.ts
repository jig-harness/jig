import type { MergeControl, MergeWishRequest } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { revealProse } from "./prose.ts";
import { randomHex } from "./protocol.ts";

export type Confirmation = MergeControl & {
  readonly title: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly comparison: NonNullable<MergeControl["comparison"]>;
};

export function confirmation(item: MergeControl): Confirmation | undefined {
  if (
    item.button !== "merge" ||
    !item.title ||
    !item.headSha ||
    !item.baseRef ||
    !item.comparison ||
    (item.protectedPaths && !("paths" in item.protectedPaths))
  )
    return undefined;
  return {
    ...item,
    title: item.title,
    headSha: item.headSha,
    baseRef: item.baseRef,
    comparison: item.comparison,
  };
}

/** Whether a person who confirms `b` confirms what they saw in `a`. The same
 * commit on newer evidence is another question. */
export function sameConfirmation(a: Confirmation, b: Confirmation): boolean {
  const snapshot = ({
    repoId,
    workId,
    prNumber,
    title,
    headSha,
    baseRef,
    button,
    comparison,
    protectedPaths,
    evidenceRevision,
    occurrenceId,
  }: Confirmation) =>
    JSON.stringify([
      repoId,
      workId,
      prNumber,
      title,
      headSha,
      baseRef,
      button,
      comparison,
      protectedPaths,
      evidenceRevision,
      occurrenceId,
    ]);
  return snapshot(a) === snapshot(b);
}

/** Names the item the Hub showed, where it gave one: an older Hub takes no such
 * field. */
export const occurrenceOf = ({ occurrenceId }: MergeControl) =>
  occurrenceId === undefined ? {} : { expectedOccurrenceId: occurrenceId };

export async function confirmedWish(
  item: Confirmation,
): Promise<MergeWishRequest["payload"] | undefined> {
  const protectedPaths = item.protectedPaths;
  if (protectedPaths) {
    if (!("paths" in protectedPaths)) return undefined;
    const bytes = new TextEncoder().encode(
      JSON.stringify(protectedPaths.paths),
    );
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const digest = `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
    if (digest !== protectedPaths.digest) return undefined;
  }
  return {
    ...occurrenceOf(item),
    workId: item.workId,
    prNumber: item.prNumber,
    mode: "merge",
    expectedHeadSha: item.headSha,
    expectedBaseRef: item.baseRef,
    expectedEvidenceRevision: item.evidenceRevision,
    idempotencyKey: randomHex(16),
    ...(protectedPaths ? { protectedPathsDigest: protectedPaths.digest } : {}),
  };
}

export function evidence(item: Confirmation): HTMLElement[] {
  const { comparison } = item;
  const paths =
    item.protectedPaths && "paths" in item.protectedPaths
      ? item.protectedPaths.paths
      : [];
  return [
    h("strong", "", revealProse(item.title)),
    h(
      "p",
      "",
      h("code", "", item.headSha),
      " into ",
      h("code", "", item.baseRef),
      " · ",
      comparison.files.length,
      comparison.files.length === 1 ? " file" : " files",
    ),
    h("p", "", "Base commit ", h("code", "", comparison.baseSha)),
    h(
      "details",
      "",
      h("summary", "", "Changed files"),
      h(
        "ul",
        "",
        ...comparison.files.map(({ path, previousPath }) =>
          h(
            "li",
            "",
            h(
              "code",
              "",
              revealProse(previousPath ? `${previousPath} → ${path}` : path),
            ),
          ),
        ),
      ),
    ),
    h(
      "details",
      "",
      h("summary", "", "Checks"),
      comparison.checks.length
        ? h(
            "ul",
            "",
            ...comparison.checks.map(({ name, status, required }) =>
              h(
                "li",
                "",
                `${revealProse(name)} · ${status}${required ? " · required" : ""}`,
              ),
            ),
          )
        : h("p", "", "GitHub reported no checks."),
    ),
    ...(paths.length
      ? [
          h("h3", "", "Protected files"),
          h(
            "ul",
            "",
            ...paths.map((path) =>
              h("li", "", h("code", "", revealProse(path))),
            ),
          ),
        ]
      : []),
  ];
}
