// Scope: whether the issue of a merge closes, or stays open because a step
// outside the code is still owed: where the repository's configuration says it
// waits, who is asked, and what the issue is told.
import {
  DEFAULT_HOLD_LABELS,
  parseHoldLabels,
} from "@jig/protocol/hold-labels";
import { isRecord } from "../../../../plugin/shared/guards.ts";
import {
  type ClosingAnswer,
  closingAnswer,
  untickedSteps,
} from "../../../../plugin/shared/operator-steps.ts";
import {
  type OpsCheck,
  opsCheckFrom,
} from "../../../../plugin/shared/ops-check.ts";
import { parseTrackerConfig } from "../../../../plugin/shared/tracker/config.ts";
import { gitHubModel } from "../../../../plugin/shared/tracker/github/model.ts";
import { githubParking } from "../../../../plugin/shared/tracker/github/parking.ts";
import type { FollowupTracker } from "./linear-tracker.ts";
import { PublicationProblem } from "./problem.ts";
import type { TrackerWrite } from "./publications.ts";

type Issue = Awaited<ReturnType<FollowupTracker["issue"]>>;
export type Move = Extract<TrackerWrite, { action: "state-transition" }>;

/** What the managed base branch says about closing an issue. */
export interface ClosingRules {
  readonly manualOpsLabel: string;
  /** The names of the states an owed step may wait in, the first one first.
   * Empty where this host cannot move an issue to one. */
  readonly waitsIn: readonly string[];
  /** The labels of the other open states. */
  readonly replaces: readonly string[];
  /** All open workflow state labels to clear when closing a GitHub issue. */
  readonly stateLabels: readonly string[];
  /** Runs the repository's ops check for an issue, where it has one. */
  readonly ask?: (key: string) => Promise<OpsCheck>;
}

/** Where a GitHub issue waits, the labels parking replaces, and the workflow
 * state labels a close may clear: never a hold label. */
function gitHubClosing(
  isGitHub: boolean,
  states: ReturnType<typeof parseTrackerConfig>["states"],
  github: ReturnType<typeof parseTrackerConfig>["github"],
  text: string | undefined,
) {
  const model = isGitHub ? gitHubModel(states, github) : undefined;
  const parking = model ? githubParking(model) : undefined;
  return {
    waitsIn: parking ? [parking.targetState] : [],
    replaces: parking?.removeLabels ?? [],
    stateLabels: clearableStateLabels(model?.stateLabels ?? [], text),
  };
}

/** The workflow state labels a close may clear: never a hold label. */
function clearableStateLabels(
  stateLabels: readonly string[],
  text: string | undefined,
): string[] {
  const holdLabels = parseHoldLabels(text ?? "") ?? DEFAULT_HOLD_LABELS;
  return stateLabels.filter(
    (name) =>
      !holdLabels.some((hold) => hold.toLowerCase() === name.toLowerCase()),
  );
}

/** The rules, or why the configuration gives none. `text` is null for a
 * configuration that is no regular file. */
export function closingRules(
  text: string | null | undefined,
  isLinear: boolean,
  ask: (
    command: readonly string[],
    key: string,
  ) => Promise<OpsCheck> = async () => ({
    status: "unchecked",
    reason: "this host cannot run it",
  }),
): ClosingRules | { readonly unreadable: string } {
  if (text === null) return { unreadable: "it is not a regular file" };
  try {
    const values = Bun.YAML.parse(text ?? "") ?? {};
    if (!isRecord(values)) return { unreadable: "it is not a mapping" };
    const words = opsCheckFrom(values.plan_epic);
    if (!words.ok) return { unreadable: words.failure.reason };
    const command = words.value;
    const { adapter, states, labels, github } = parseTrackerConfig(values);
    return {
      manualOpsLabel: labels.manualOps,
      ...(isLinear
        ? {
            waitsIn: [states.ops_pending, states.in_review],
            replaces: [],
            stateLabels: [],
          }
        : gitHubClosing(adapter === "github", states, github, text)),
      ...(command ? { ask: (key: string) => ask(command, key) } : {}),
    };
  } catch (error) {
    return {
      unreadable: error instanceof Error ? error.message : String(error),
    };
  }
}

/** The first of the states that the tracker has. */
async function stateFor(
  tracker: FollowupTracker,
  issue: string,
  waitsIn: readonly string[],
): Promise<string | undefined> {
  for (const state of waitsIn)
    try {
      if (await tracker.canPark(issue, state)) return state;
    } catch (error) {
      if (!(error instanceof PublicationProblem)) throw error;
    }
  return undefined;
}

const STEPS = 50;
const STEP_LENGTH = 500;

/** What the issue is told of the steps it waits for. */
function owedText(
  { why, steps }: Extract<ClosingAnswer, { closes: false }>,
  state: string | undefined,
): string {
  const more = steps.length - STEPS;
  return [
    `This issue stays open${state ? ` in ${state}` : ""}, waiting for a step outside the code: ${why}.`,
    ...(steps.length
      ? [
          [
            ...steps
              .slice(0, STEPS)
              .map((step) => `- [ ] ${step.slice(0, STEP_LENGTH)}`),
            ...(more > 0 ? [`- and ${more} more in the description`] : []),
          ].join("\n"),
        ]
      : []),
    "A person closes it once every step is done.",
  ].join("\n\n");
}

export interface Settled {
  readonly writes: readonly Move[];
  /** What the comment adds. */
  readonly says?: string;
  readonly leftOut: readonly string[];
  /** Whether the comment records why an operator step is still owed. */
  readonly operatorSteps?: true;
}

/** How an issue ends whose change is merged and complete. `isAskedToWait`
 * says that the agent itself found a step that is owed. */
export async function settleIssue(
  tracker: FollowupTracker,
  issue: string,
  shown: Issue,
  rules: ReturnType<typeof closingRules>,
  close: Move,
  isAskedToWait: boolean,
): Promise<Settled> {
  if ("unreadable" in rules)
    return {
      writes: [],
      leftOut: [
        `The issue is not closed, because .config/jig.yaml of the base branch cannot be used: ${rules.unreadable}`,
      ],
    };
  const { manualOpsLabel, waitsIn, replaces, ask } = rules;
  const answer: ClosingAnswer = isAskedToWait
    ? {
        closes: false,
        why: "the follow-up of the merge found one that is still owed",
        steps: untickedSteps(shown.body),
      }
    : await closingAnswer(
        shown,
        manualOpsLabel,
        ask && (() => ask(shown.issueKey ?? `#${issue}`)),
      );
  if (answer.closes)
    return {
      writes: [
        {
          ...close,
          ...(rules.stateLabels.length
            ? { clearLabels: rules.stateLabels }
            : {}),
        },
      ],
      leftOut: [],
      ...(answer.checked
        ? {
            says: "The repository's ops check says that every operator step is complete.",
          }
        : {}),
    };
  const state = await stateFor(tracker, issue, waitsIn);
  return {
    writes: state
      ? [
          {
            action: "state-transition",
            state,
            parks: replaces,
          },
        ]
      : [],
    says: owedText(answer, state),
    operatorSteps: true,
    leftOut: [
      `The issue is not closed: ${answer.why}`,
      ...(state
        ? []
        : ["This host cannot move the issue to an ops-pending state"]),
    ],
  };
}
