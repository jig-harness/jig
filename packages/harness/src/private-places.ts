// Scope: where a person's home keeps credentials and the settings of the
// tools that use them: what an isolated agent must not find, and what the
// doctor asks after for a pass that runs without isolation.

/** Paths below the home directory. */
export const PRIVATE_IN_HOME = [
  ".aws",
  ".claude",
  ".claude.json",
  ".codex",
  ".config/gh",
  ".config/git",
  ".config/opencode",
  ".docker",
  ".git-credentials",
  ".gitconfig",
  ".gnupg",
  ".jig/dispatcher",
  ".jig/harness/installation.json",
  ".jig/topic-leads",
  ".kube",
  ".local/share/opencode",
  ".netrc",
  ".npmrc",
  ".ssh",
];
