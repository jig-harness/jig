/**
 * A dispatched pickup's or follow-up's pass that stops for a person is told
 * to frame the decision it asks for and record it with its result, under
 * its own record's token, keeping the `Question:` line that ends its output.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
    // A hook run before a required validation would spend one of its runs, so
    // the validation runs first and the push follows it.
    expect(prompt).toContain(
      "Where the pre-push hook may run the full gates, run the required validation first and push after it",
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
      const expected = [
        "at most twice for each validation the repository's plan and the skill's workflow require",
        "only the checks it named",
        "never in the background",
        "two thirds of it have passed",
        "cause gates-failed",
        "its gate_failure only when the base commit and the failing check are both known",
        "a pre-push hook that runs the full gates counts as a run, and a failed run counts too",
        "the pre-push hook will not run the full gates again; otherwise push nothing, since that push would launch another full run or break the repository's validation rule",
        "A validation required before a commit or the pre-PR review runs and passes before it, and no pre-push hook run can satisfy it",
        "a hook run before it counts as one of its two runs, and the full gate command itself still runs for it when the hook has spent one",
        "Where the final push's hook will run the full gates, the pass makes no push before that validation, so no early hook run spends one of its two runs",
        "the final push's pre-push hook runs after those validations, is never a substitute for one, and reserves one of that validation's two runs",
        "runs the full gate command itself at most once for that validation before the final push, and a successful first full run leaves the final hook's run as its second",
        "a second full run for that validation runs only once those pass and when a run remains that the final push's hook has not reserved",
        "a failed first direct run leaves no second run before the final push where that hook will run the full gates",
        "When the final push's hook fails, fix what it named and rerun only the checks it named",
        "a fix that changes committed content runs the complete validation plan and every applicable `do_item.gates` approval on the repair before its commit, as the skill's commit step requires, then repeats the pre-PR review (a new validation with its own two runs) before another push",
        "a fix that changes nothing committed, an unrelated failure, or a second final-hook failure stops without pushing again, pushes nothing, records failed",
        "the repository does not require validation before every push",
        "run every full run and targeted check under a timeout that ends before the deadline",
        "start no full run or targeted rerun that cannot finish before it",
        "run every push whose pre-push hook may run the full gates",
        "the early push, the stop path's push and the final push",
        "under that same timeout ending before the deadline",
        "start no such push that cannot finish before it",
      ];
      for (const text of expected) expect(line).toContain(text);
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

  it("states one canonical validation bound in the prompt and the dispatched-pass reference", () => {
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
    const line = prompt
      .split("\n")
      .find((l) => l.startsWith("Bound validation retries"));
    expect(line).toBeDefined();
    const doc = readFileSync(
      resolve(
        import.meta.dir,
        "../../skills/do-item/references/dispatched-passes.md",
      ),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(doc).toContain((line ?? "").replace(/\s+/g, " "));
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
