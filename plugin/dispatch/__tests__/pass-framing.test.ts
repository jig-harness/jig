/**
 * A dispatched pickup's or follow-up's pass that stops for a person is told
 * to frame the decision it asks for and record it with its result, under
 * its own record's token, keeping the `Question:` line that ends its output.
 */
import { describe, expect, it } from "bun:test";
import type { LaunchRecord } from "../lib/launches.ts";
import {
  followupPassArgv,
  pickupPassArgv,
  stewardPassArgv,
} from "../lib/session.ts";

const record = {
  id: "20261110T000000Z-00000000",
  token: "0".repeat(32),
  action: "pickup",
  repo: "owner/repo",
  pr: 12,
  item: "#1",
  marker: 41,
  command: "/followup",
  vendor: "claude",
  model: null,
  effort: null,
  sessionId: null,
} as unknown as LaunchRecord;

describe("a pass's prompt", () => {
  for (const [name, argv] of [
    ["pickup", pickupPassArgv(record, [])],
    ["follow-up", followupPassArgv({ ...record, action: "followup" }, [])],
  ] as const) {
    it(`${name}: frames a stop for a person and records it with the result`, () => {
      const prompt = argv.at(-1) ?? "";
      expect(prompt).toContain('"schema":"parked-decision/v1"');
      expect(prompt).toContain("<result-cmd> failed --decision <that file>");
      expect(prompt).toContain(`dispatch result ${record.id} ${record.token}`);
      expect(prompt).toContain(
        'end your output with one line that starts "Question:"',
      );
      expect(prompt).toContain("record failed without --decision");
    });
  }
});

describe("a pass's closing report", () => {
  for (const [name, argv] of [
    ["pickup", pickupPassArgv(record, [])],
    ["follow-up", followupPassArgv({ ...record, action: "followup" }, [])],
    [
      "steward",
      stewardPassArgv(
        { ...record, action: "steward", item: null, pr: null },
        [],
      ),
    ],
  ] as const) {
    it(`${name}: asks for the report as its last act, under its record's token`, () => {
      const prompt = argv.at(-1) ?? "";
      const lines = prompt.split("\n");
      expect(lines.some((line) => line.startsWith("As your last act"))).toBe(
        true,
      );
      expect(prompt).toContain('"schema":"closing-report/v1"');
      expect(prompt).toContain(
        `dispatch report ${record.id} ${record.token} <that file>`,
      );
      expect(prompt).toContain(
        "needs-person, refused, gates-failed, tool-failed",
      );
      expect(prompt).toContain(
        "Merge, Decide, Authorize, Reply, Do, Investigate",
      );
      expect(prompt).toContain("pr:#<number>, commit:<sha>");
    });
  }

  it("pickup: records its result once the drive is armed and goes on, the report at the end", () => {
    const prompt = pickupPassArgv(record, []).at(-1) ?? "";
    expect(prompt).toContain(
      "record this as soon as the drive is armed, then go on",
    );
    expect(prompt.indexOf("dispatch result")).toBeLessThan(
      prompt.indexOf("dispatch report"),
    );
    expect(prompt).toContain('"mode":"delegated"');
    expect(prompt).toContain('"mode":"in-session"');
  });

  it("pickup: makes the delegation instruction independently observable", () => {
    const prompt = pickupPassArgv(record, []).at(-1) ?? "";
    expect(prompt).toContain(
      'When this pickup implemented the change, include "delegation"',
    );
  });
});

describe("a pass's background work", () => {
  for (const [name, argv] of [
    ["pickup", pickupPassArgv(record, [])],
    ["follow-up", followupPassArgv({ ...record, action: "followup" }, [])],
    [
      "steward",
      stewardPassArgv(
        { ...record, action: "steward", item: null, pr: null },
        [],
      ),
    ],
  ] as const) {
    it(`${name}: keeps long steps in the foreground and bounds a wait on another agent`, () => {
      const prompt = argv.at(-1) ?? "";
      expect(prompt).toContain("This pass has no next turn");
      expect(prompt).toContain("in the foreground");
      expect(prompt).toContain("bound the wait");
    });
  }

  it("pickup: pushes committed work before a long validation step", () => {
    const prompt = pickupPassArgv(record, []).at(-1) ?? "";
    expect(prompt).toContain("push the branch before a long validation step");
    // A push that may run the full gates through the pre-push hook is bounded
    // like a validation run, the final push included.
    expect(prompt).toContain(
      "Each push whose pre-push hook may run the full gates, including the final push, runs under the timeout and cutoff the validation bound below sets",
    );
  });
});

describe("a pickup's validation retries", () => {
  for (const [name, argv] of [
    ["single item", pickupPassArgv(record, [])],
    [
      "fixed batch",
      pickupPassArgv(
        {
          ...record,
          batchItems: [
            { key: "#1", person: "factory" },
            { key: "#2", person: "factory" },
          ],
        } as unknown as LaunchRecord,
        [],
      ),
    ],
  ] as const) {
    it(`${name}: bounds full-gate runs, scopes reruns to the failing checks and parks before the deadline`, () => {
      const prompt = argv.at(-1) ?? "";
      const [line] = prompt
        .split("\n")
        .filter((l) => l.startsWith("Bound validation retries"));
      expect(line).toBeDefined();
      expect(line).toContain(
        "at most twice for each validation the repository's plan and the skill's workflow require",
      );
      expect(line).toContain("only the checks it named");
      expect(line).toContain("never in the background");
      expect(line).toContain("two thirds of it have passed");
      expect(line).toContain("cause gates-failed");
      expect(line).toContain(
        "its gate_failure only when the base commit and the failing check are both known",
      );
      // A pre-push hook that runs the full gates counts as a run, so a stop
      // path that would push through it again is ruled out.
      expect(line).toContain(
        "a pre-push hook that runs the full gates counts as a run",
      );
      expect(line).toContain(
        "where the pre-push hook runs the full gates and both runs are spent",
      );
      // A required validation runs before its commit or review; a hook run
      // before it spends one of its two runs but never satisfies it, so the
      // direct full run is still permitted. The final push's hook runs after
      // those validations, spends none of their runs and substitutes for
      // none, so the recovery path still pushes and opens the pull request.
      expect(line).toContain(
        "A validation required before a commit or the pre-PR review runs and passes before it, and no pre-push hook run can satisfy it",
      );
      expect(line).toContain(
        "a hook run before it counts as one of its two runs, and the full gate command itself still runs for it when the hook has spent one",
      );
      expect(line).toContain(
        "The final push's pre-push hook runs after those validations: it is neither one of their runs nor a substitute for one",
      );
      expect(line).toContain(
        "once a required validation has passed, the pass still makes the final push even after both runs are spent",
      );
      expect(line).toContain(
        "start the second full run for that validation only once those pass",
      );
      // Where a repository requires validation before every push, that wins.
      expect(line).toContain(
        "where the repository requires validation before every push, push nothing",
      );
      // Validation commands carry a timeout before the deadline, and targeted
      // reruns stop at the cutoff with them.
      expect(line).toContain(
        "run every full run and targeted check under a timeout that ends before the deadline",
      );
      expect(line).toContain(
        "start no full run or targeted rerun that cannot finish before it",
      );
      // A push that may run the full gates through the pre-push hook runs
      // under the same timeout and cutoff, the stop path's and final push
      // included.
      expect(line).toContain(
        "run every push whose pre-push hook may run the full gates",
      );
      expect(line).toContain(
        "the early push, the stop path's push and the final push",
      );
      expect(line).toContain(
        "under that same timeout ending before the deadline",
      );
      expect(line).toContain("start no such push that cannot finish before it");
      // A rule in the static prefix, ahead of the launch footer, so it stays cacheable.
      const footer = prompt.indexOf("\n---\n");
      expect(footer).toBeGreaterThan(0);
      expect(prompt.indexOf(line ?? "")).toBeLessThan(footer);
    });
  }

  it("single item: leaves a fixed batch's required validations out of its bound", () => {
    const prompt = pickupPassArgv(record, []).at(-1) ?? "";
    expect(prompt).not.toContain("whole-batch validation");
  });

  it("fixed batch: counts each member's staged validation and the whole-batch validation as required, never as retries", () => {
    const prompt =
      pickupPassArgv(
        {
          ...record,
          batchItems: [
            { key: "#1", person: "factory" },
            { key: "#2", person: "factory" },
          ],
        } as unknown as LaunchRecord,
        [],
      ).at(-1) ?? "";
    const [line] = prompt
      .split("\n")
      .filter((l) => l.startsWith("Bound validation retries"));
    expect(line).toBeDefined();
    expect(line).toContain(
      "the repository's validation plan on each member's staged work before its commit and once over the whole batch diff before the pull request are each a required validation of its own, never a retry",
    );
    expect(line).toContain("never drop the whole-batch validation");
  });

  it("leaves follow-up and steward passes without the pickup's validation bound", () => {
    for (const argv of [
      followupPassArgv({ ...record, action: "followup" }, []),
      stewardPassArgv(
        { ...record, action: "steward", item: null, pr: null },
        [],
      ),
    ])
      expect(argv.at(-1) ?? "").not.toContain("Bound validation retries");
  });
});
