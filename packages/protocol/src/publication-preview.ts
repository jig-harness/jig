import type { PublicationPreview } from "./contract/entry.ts";
import { WIRE_PUBLICATION_REFUSALS } from "./publication-refusal-wire.ts";

/** The bytes the publisher, Hub and browser agree the person reviewed. */
export function publicationPreviewBytes({
  commit,
  title,
  body,
  files,
  protectedFiles,
  diff,
  round,
}: Omit<PublicationPreview, "digest">): Uint8Array<ArrayBuffer> {
  const review: unknown[] = [
    commit,
    title,
    body,
    files,
    protectedFiles,
    diff ?? null,
  ];
  if (round)
    review.push([
      round.prNumber,
      round.headSha,
      round.baseSha,
      round.baseBranch,
      round.patchDigest ?? null,
      round.replies.map(({ threadId, threadRevision, body, resolve }) => [
        threadId,
        threadRevision,
        body,
        resolve,
      ]),
      ...(round.conflict
        ? [
            [
              round.conflict.outside,
              round.conflict.files.map(({ path, side }) => [
                path,
                side ?? null,
              ]),
            ],
          ]
        : []),
    ]);
  return new TextEncoder().encode(JSON.stringify(review));
}

/** Fallback shown when a host sends a refusal summary outside `publicationRefusals`. */
export const UNKNOWN_PUBLICATION_REFUSAL =
  "The machine refused to publish this attempt.";

/** Fixed messages that can be shown in Work and recorded in recovery state. */
export const publicationRefusals = {
  "branch-absent": "The approved branch is missing.",
  "branch-moved":
    "The approved branch no longer points to the approved commit.",
  "base-changed": "The approved destination branch changed.",
  "another-pull": "Another pull request uses the approved branch.",
  "push-unproven": "There is no recorded push of the approved commit.",
  "destination-changed":
    "The saved approval does not match this publication's destination.",
  "default-branch-changed":
    "The default branch changed after the proposal was prepared.",
  "protected-files-changed":
    "The protected files changed after the proposal was prepared.",
  "protected-file-added":
    "The base branch protects a changed file since the proposal was prepared.",
  "workflow-push-right":
    "This installation lacks permission to push workflow file changes.",
  "repo-unconfigured":
    "This machine's publisher settings do not name the repository.",
  "branch-is-base": "The attempt's branch is a base branch.",
  "round-branch-is-base": "The round's branch is a base branch.",
  "round-branch-foreign":
    "The round's branch is not one that a Jig machine made.",
  "approval-unavailable":
    "Dashboard approval became unavailable during the round.",
  "destination-unconfigured":
    "The publication's destination is no longer configured.",
  "patch-changed": "The attempt already proposed another patch.",
  "missing-patch": "The proposal has no patch.",
  "hub-unadmitted": "Jig did not admit a publication write.",
  "write-refused": "A publication write was refused by the destination.",
  "write-failed": "A publication write did not succeed.",
  "issue-changed": "The issue changed while the attempt worked on it.",
  "issue-closed": "The issue was closed while the attempt worked on it.",
  "issue-held": "The issue got a hold label while the attempt worked on it.",
  "hold-settings-invalid":
    "The repository's hold-label settings are invalid, which holds its issues.",
  "issue-unmarked":
    "The issue's pickup label was taken off while the attempt worked on it.",
  "issue-reassigned":
    "The issue was taken back from its assignee while the attempt worked on it.",
  "issue-hidden":
    "Jig can no longer see the issue: it is gone, or Jig may not read it any more.",
  "issue-unread":
    "Jig could not read the issue again, so it did not publish the result.",
  "issue-missing": "The issue is not there any more.",
  "merge-not-found":
    "GitHub does not show this merge of a pull request that Jig looks after.",
  "linear-merge-not-found":
    "GitHub does not show this merge of a pull request for this Linear issue.",
  "pull-branches-changed":
    "The pull request no longer uses the recorded base and head branches.",
  "forge-repo-mismatch": "GitHub answered for another repository.",
  "deferrals-too-long": "The combined deferrals are too long to file.",
  "base-branch-invalid": "The base branch has no valid name.",
  "base-missing-commit":
    "The base branch does not contain the commit the attempt started from.",
  "git-command-failed":
    "This machine's git command failed while preparing publication.",
  "git-attributes-failed":
    "This machine's git could not read the attributes of the files in conflict.",
  "git-conflict-markers-failed":
    "This machine's git could not look for conflict markers.",
  "git-merge-failed":
    "This machine's git could not merge the base branch itself.",
  "record-damaged": "This machine's local publication record is damaged.",
  "record-missing": "This machine's local publication record is missing.",
  "linear-work-invalid": "Not a Linear issue work ID.",
  "linear-token-missing":
    "This machine has no Linear token configured for the issue's organization.",
  "linear-team-unserved":
    "This machine does not serve the issue's Linear team.",
  "linear-team-mismatch":
    "The issue's Linear team maps to a different repository.",
  "linear-state-ambiguous":
    "Linear team has no unique matching workflow state.",
  "linear-state-missing":
    "Linear team has no single completed workflow state; configure settleState.",
  "linear-viewer-missing":
    "Linear did not report the token's viewer ID for assignee.",
  "linear-assignee-unconfirmed":
    "Linear did not confirm the configured assignee.",
  "linear-assignee-hidden":
    "The configured Linear assignee is not visible in the organization.",
} as const;

export type PublicationRefusalCode = keyof typeof publicationRefusals;

/** Format a publisher refusal message carrying its wire-compatible catalog sentence first. */
export function formatPublicationRefusal(
  code: PublicationRefusalCode,
  detail?: string,
): string {
  const base =
    (
      WIRE_PUBLICATION_REFUSALS as Partial<
        Record<PublicationRefusalCode, string>
      >
    )[code] ?? publicationRefusals[code];
  const extra = detail?.trim();
  return extra ? `${base} ${extra}` : base;
}

const REFUSAL_ENTRIES = [
  ...(Object.entries(publicationRefusals) as [
    PublicationRefusalCode,
    string,
  ][]),
  ...(Object.entries(WIRE_PUBLICATION_REFUSALS) as [
    PublicationRefusalCode,
    string,
  ][]),
].sort((a, b) => b[1].length - a[1].length);

/** Patterns emitted by older hosts before parameterized refusals carried their fixed catalog prefix. */
const LEGACY_REFUSAL_PATTERNS: readonly (readonly [
  PublicationRefusalCode,
  RegExp,
])[] = [
  ["workflow-push-right", /^Cannot push workflow file\(s\) /],
  ["repo-unconfigured", /^This host's publisher settings do not name /],
  ["hub-unadmitted", /^The hub does not admit it:/],
  ["write-refused", / was refused:/],
  ["write-failed", / did not succeed$/],
  ["forge-repo-mismatch", /^GitHub answers for another repository than /],
  ["git-command-failed", /^This host's git could not \S+ \(exit code -?\d+\)$/],
  ["record-damaged", /^This host's record of the publication is damaged at /],
  ["record-missing", /^This host's record of the publication is missing at /],
  [
    "linear-token-missing",
    /^This host has no Linear token configured for organization /,
  ],
  ["linear-team-unserved", /^This host does not serve Linear team /],
  ["linear-team-mismatch", /^Linear team \S+ maps to .+, not /],
  [
    "linear-state-ambiguous",
    /^Linear team has no unique workflow state named "/,
  ],
  ["linear-assignee-unconfirmed", /^Linear did not confirm assignee /],
  [
    "linear-assignee-hidden",
    /^Linear assignee .+ is not visible in organization /,
  ],
];

const stripPeriod = (text: string) =>
  text.endsWith(".") ? text.slice(0, -1) : text;

/** Identify a catalogued refusal code from a host's terminal refusal summary. */
export function publicationRefusalCode(
  summary: string | undefined,
): PublicationRefusalCode | undefined {
  if (!summary) return undefined;
  const lines = summary
    .split("\n")
    .map((raw) => raw.trim())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    const bare = stripPeriod(line);
    for (const [code, message] of REFUSAL_ENTRIES) {
      if (
        line === message ||
        bare === stripPeriod(message) ||
        line.startsWith(`${message} `)
      )
        return code;
    }
  }
  for (const line of lines) {
    const bare = stripPeriod(line);
    for (const [code, pattern] of LEGACY_REFUSAL_PATTERNS) {
      if (pattern.test(bare)) return code;
    }
  }
  return undefined;
}
