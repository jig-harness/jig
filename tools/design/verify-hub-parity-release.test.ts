import { afterEach, describe, expect, test } from "bun:test";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import type { Timing } from "./hub-parity/timing.ts";
import { fixtures, PARITY, REPO_ROOT } from "./hub-parity/test-helpers.ts";

const { copyParity, editCase, treeListing, cleanup } = fixtures();

afterEach(cleanup);

/** The commands that a captured release had and that are on no deletion list. */
const KEPT = [
  "budget",
  "completion",
  "doctor",
  "gc",
  "help",
  "install",
  "receipts",
  "run",
  "status",
  "uninstall",
  "upgrade",
];
/** The harness's own commands, which no captured release had: a tree that lost one fails. */
const HARNESS_OWN = [
  "rollback",
  "verify",
  "version",
  "stdio",
  "skill",
  "topic",
  "decision",
  "task",
];

describe("hub parity release", () => {
  test("a tree that dropped the dispatch, hub, send, ask and worker commands still passes against the captured release", () => {
    const tree = treeListing([...KEPT, ...HARNESS_OWN]);
    expect(verifyHubParity(tree, PARITY)).toEqual([]);
  });

  test("a tree workflow with no parity entry still fails when the tree dropped others", () => {
    const tree = treeListing([...KEPT, "invented", ...HARNESS_OWN]);
    expect(verifyHubParity(tree, PARITY)).toEqual([
      "cli:invented is supported by the release but has no parity entry",
    ]);
  });

  test("a tree that dropped a command of a captured release without listing it fails", () => {
    const tree = treeListing([
      ...KEPT.filter((name) => name !== "budget"),
      ...HARNESS_OWN,
    ]);
    expect(verifyHubParity(tree, PARITY)).toEqual([
      "cli:budget: a captured release installs it and this tree does not, but deletions.json lists no deletion of it",
    ]);
  });

  test("a tree that lost a command no captured release had fails", () => {
    const tree = treeListing([
      ...KEPT,
      ...HARNESS_OWN.filter((name) => name !== "verify"),
    ]);
    expect(verifyHubParity(tree, PARITY)).toEqual([
      "cli:verify is not a workflow of the tree or a captured release",
    ]);
  });

  test("every scenario's wall time is collected on request", () => {
    const timings: Timing[] = [];
    verifyHubParity(REPO_ROOT, PARITY, timings);
    const scenarios = timings.map((t) => t.scenario);
    expect(scenarios).toContain("workflow/pickup");
    expect(scenarios).toContain("review/overflow");
  });

  test("an exercise must record a result or failure in a mapped case", () => {
    const dir = copyParity();
    editCase(dir, "local-work", (c) => {
      c.events.push({
        type: "exercise",
        at: 9999,
        workflow: "cli:install",
        duty: "result",
        outcome: "failed",
        result: "writes each component's timer and the jig command",
      });
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case local-work: exercise at 9999s outcome failed does not match result",
    );
  });
});
