// Scope: what `jig run` can run. A later command is added here: its name, the
// skill that does it and whether it needs to be told what to work on.

export interface Workflow {
  /** The skill of the installed plugin that does the work. */
  readonly skill: string;
  /** The fewest arguments it makes sense with. */
  readonly least: number;
  /**
   * What the arguments name: one existing pull request, an item with free text
   * beside it, or work in the checkout itself, described in the skill's own
   * words, files, branches and options.
   */
  readonly target: "pull" | "item" | "checkout";
  /** How the skill is told its pull request: by its address, or by its number in the checkout's repository. */
  readonly pullAs?: "address" | "number";
  /** The options it takes, which hold no value; a checkout's workflow reads its own. */
  readonly flags: readonly string[];
}

/** A skill that works on what the checkout holds and may be told nothing more. */
const inCheckout = (skill: string) => ({
  skill,
  least: 0,
  target: "checkout" as const,
  flags: [] as readonly string[],
});

export const WORKFLOWS = {
  "do-item": {
    skill: "jig:do-item",
    least: 1,
    target: "item",
    flags: [] as readonly string[],
  },
  "drive-pr": {
    skill: "jig:drive-pr",
    least: 1,
    target: "pull",
    flags: [
      "--bots-only",
      "--keep-draft",
      "--targeted-checks",
    ] as readonly string[],
  },
  followup: {
    skill: "jig:followup",
    least: 1,
    target: "pull",
    flags: [] as readonly string[],
  },
  "resolve-review-comments": {
    skill: "jig:resolve-review-comments",
    least: 0,
    target: "pull",
    pullAs: "number",
    flags: ["--bots-only", "--dry-run"] as readonly string[],
  },
  "resolve-conflicts": inCheckout("jig:resolve-conflicts"),
  review: inCheckout("jig:review"),
  "fix-ci": inCheckout("jig:fix-ci"),
  "change-areas": inCheckout("jig:change-areas"),
  changelog: inCheckout("jig:changelog"),
  reflect: inCheckout("jig:reflect"),
  "review-reflections": inCheckout("jig:review-reflections"),
} satisfies Readonly<Record<string, Workflow>>;

export type WorkflowName = keyof typeof WORKFLOWS;
export const WORKFLOW_NAMES = Object.keys(WORKFLOWS) as readonly WorkflowName[];
