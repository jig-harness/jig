// Scope: what `jig run` can run. A later command is added here: its name, the
// skill that does it and whether it needs to be told what to work on.

export interface Workflow {
  /** The skill of the installed plugin that does the work. */
  readonly skill: string;
  /** The fewest arguments it makes sense with. */
  readonly least: number;
}

export const WORKFLOWS = {
  "do-item": { skill: "jig:do-item", least: 1 },
  "drive-pr": { skill: "jig:drive-pr", least: 0 },
  followup: { skill: "jig:followup", least: 0 },
} satisfies Readonly<Record<string, Workflow>>;

export type WorkflowName = keyof typeof WORKFLOWS;
export const WORKFLOW_NAMES = Object.keys(WORKFLOWS) as readonly WorkflowName[];
