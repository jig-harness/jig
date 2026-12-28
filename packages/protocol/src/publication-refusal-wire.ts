// Wire refusal prefixes emitted by dispatchers (releases 24–27 and newer) so
// older Hubs that classify `work.result.summary` against the pre-ADR-0037
// wording still recognize every catalogued code. The Hub renders user-facing
// copy from `publicationRefusals` in `publication-preview.ts`.
export const WIRE_PUBLICATION_REFUSALS = {
  "repo-unconfigured":
    "This host's publisher settings do not name the repository.",
  "round-branch-foreign":
    "The round's branch is not one that a host of Jig made.",
  "hub-unadmitted": "The Hub did not admit a publication write.",
  "git-command-failed":
    "This host's git command failed while preparing publication.",
  "git-attributes-failed":
    "This host's git could not read the attributes of the files in conflict.",
  "git-conflict-markers-failed":
    "This host's git could not look for conflict markers.",
  "git-merge-failed": "This host's git could not merge the base branch itself.",
  "record-damaged": "This host's local publication record is damaged.",
  "record-missing": "This host's local publication record is missing.",
  "linear-token-missing":
    "This host has no Linear token configured for the issue's organization.",
  "linear-team-unserved": "This host does not serve the issue's Linear team.",
} as const;
