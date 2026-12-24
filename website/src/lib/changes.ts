/**
 * The changes on the overview's lanes (components/factory/Floor.astro): for
 * each, its state and what every mark on its road means. A mark's text says
 * what an agent or a person does there and what the change waits for, so each
 * reads without the others. A road's stops are lib/scene.ts's, in order; the
 * question's diamond is its last.
 */
import type { LaneState } from "./scene.ts";

export interface Mark {
  title: string;
  text: string;
}
export interface Change {
  id: string;
  name: string;
  state: LaneState;
  status: string;
  marks: readonly Mark[];
}

export const CHANGES: readonly Change[] = [
  {
    id: "ready",
    name: "Keep the filter when you go back",
    state: "ready",
    status: "Repaired and ready",
    marks: [
      {
        title: "An agent started on this change",
        text: "It got a copy of the repository to itself. No other agent writes there, so several can work at once.",
      },
      {
        title: "A review found a mistake",
        text: "Another agent read the pull request and left a comment. The change cannot go on while a comment has no answer.",
      },
      {
        title: "The mistake was repaired",
        text: "The agent corrected the code, ran the checks again and answered the comment.",
      },
      {
        title: "The corrected code was reviewed",
        text: "A review counts only for the code it read. The new version therefore got a review of its own.",
      },
      {
        title: "Ready for a person to merge",
        text: "The checks pass and every comment has an answer. A person reads the result and decides.",
      },
    ],
  },
  {
    id: "question",
    name: "Send a reminder before a booking",
    state: "question",
    status: "Waits for an answer",
    marks: [
      {
        title: "This change started while others were running",
        text: "It does not wait for the change above it. Each one has a branch and a pull request of its own.",
      },
      {
        title: "The pull request is open",
        text: "It opened early, as a draft. The checks and the reviewers could start before the code was finished.",
      },
      {
        title: "A person has to answer a question",
        text: "The issue left something open that only the team can decide. The agent wrote the question on the pull request and stopped. The other changes keep moving.",
      },
    ],
  },
  {
    id: "repair",
    name: "Make the search page load faster",
    state: "repair",
    status: "In repair",
    marks: [
      {
        title: "The agent read the rules first",
        text: "The repository says how code in this part is written and tested. The agent read that before it changed anything.",
      },
      {
        title: "The pull request went to the checks",
        text: "The team's tests ran on the new code, on a server and not on the agent's word.",
      },
      {
        title: "A check failed, and an agent repairs it",
        text: "The agent reads the error, corrects the code and sends it through the checks again. After a set number of repairs it stops and a person takes over.",
      },
    ],
  },
  {
    id: "moving",
    name: "Show opening hours on the map",
    state: "moving",
    status: "Being built",
    marks: [
      {
        title: "The issue was clear enough to start",
        text: "It says what should change and how to see that it is done. An agent turned that into a plan.",
      },
      {
        title: "The agent writes the code",
        text: "It writes the tests with it, so the change brings the proof that it works.",
      },
      {
        title: "A review before anyone else sees it",
        text: "The change is read against the repository's rules on the agent's own machine. Then the pull request opens.",
      },
    ],
  },
];
