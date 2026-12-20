// Scope: what `jig run` can run. A later command is added here: its name, the
// skill that does it and whether it needs to be told what to work on.

export interface Workflow {
  /** The skill of the installed plugin that does the work. */
  readonly skill: string;
  /** The fewest arguments it makes sense with. */
  readonly least: number;
  /** What the arguments name: one existing pull request, or an item with free text beside it. */
  readonly target: "pull" | "item";
  /** The options it takes, which hold no value. */
  readonly flags: readonly string[];
}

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
} satisfies Readonly<Record<string, Workflow>>;

export type WorkflowName = keyof typeof WORKFLOWS;
export const WORKFLOW_NAMES = Object.keys(WORKFLOWS) as readonly WorkflowName[];
