/**
 * The stations a change passes on the home page's scene, and what happens at
 * each: who acts, on what, and what must be true before the change moves on.
 * The scene lights the one it explains, and the same sentences are the
 * page's list for a reader without the scene. The facts are FACTORY.md's.
 */
import type { IsoRoute, IsoStation } from "./scene.ts";

export interface Step extends IsoStation {
  text: string;
}

export const VIEW = { w: 760, h: 535 };

export const STEPS: readonly Step[] = [
  {
    id: "issue",
    name: "Issue",
    x: 96,
    y: 271,
    emblem: "document",
    tone: "accent",
    text: "Someone on your team writes down what should change. An agent picks the issue up and reads your repository's rules.",
  },
  {
    id: "build",
    name: "Build",
    x: 224,
    y: 201,
    emblem: "code",
    tone: "accent",
    text: "The agent writes the code and its tests in a separate copy of the repository, then opens a pull request.",
  },
  {
    id: "check",
    name: "Check",
    x: 368,
    y: 277,
    emblem: "flask",
    tone: "accent",
    text: "Your team's tests and rules run on the new code. If something fails, the change goes to Repair.",
  },
  {
    id: "repair",
    name: "Repair",
    x: 368,
    y: 415,
    emblem: "wrench",
    tone: "amber",
    lower: true,
    text: "An agent fixes what failed, and the checks run again on the new code. If it cannot fix it, it stops and asks a person.",
  },
  {
    id: "review",
    name: "Review",
    x: 515,
    y: 199,
    emblem: "magnifier",
    tone: "blue",
    text: "Agents that did not write the code read it and report what they find. Each finding is fixed, or answered with a reason.",
  },
  {
    id: "merge",
    name: "Merge",
    x: 654,
    y: 271,
    emblem: "person",
    tone: "blue",
    text: "A person reads the result and decides whether to merge. If the code changes again, it is checked and reviewed again first.",
  },
];

/** The way through, and the loop from Check down to Repair and back. */
export const LINE: IsoRoute = {
  d: "M-76 370L96 271L211 205Q224 197 238 205L354 272Q368 280 382 272L501 203Q515 195 529 203L640 267Q654 275 668 267L949 105",
  tone: "accent",
};
export const LOOP: IsoRoute = {
  d: "M368 277L477 340Q490 348 477 356L382 411Q368 419 354 411L259 356Q246 348 259 340L368 277",
  tone: "amber",
};
