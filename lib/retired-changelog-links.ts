/**
 * Released CHANGELOG entries keep the links they were published with. These
 * targets are the ones `main` no longer holds; each exists at the frozen
 * release. A target that is not listed is checked like any other link, so a
 * typo stays a failure.
 */
const FROZEN_RELEASE = "v0.442.5";

const RETIRED: ReadonlySet<string> = new Set([
  "plugin/CONFIGURATION.md#the-capacity-plan-catalog",
  "plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal",
  "plugin/CONFIGURATION.md#when-an-outside-system-refuses-or-does-not-answer",
  "plugin/README.md#every-need-is-a-decision",
  "plugin/protocol/steward-records.md",
  "plugin/skills/capacity/README.md",
  "plugin/skills/capacity/references/review-usage-schema.md",
  "plugin/skills/steward/README.md",
]);

/** The repository path, with its tag, of a retired CHANGELOG target; null for any other link. */
export function retiredChangelogLink(
  file: string,
  target: string,
): string | null {
  return file === "CHANGELOG.md" && RETIRED.has(target)
    ? `${FROZEN_RELEASE}/${target}`
    : null;
}
