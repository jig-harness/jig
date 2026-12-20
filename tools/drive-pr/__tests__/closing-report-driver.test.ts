/**
 * drive-pr: the closing report `drive.ts` composes at its stop
 * (`lib/driver/closing-report.ts`): the 600-character `concluded`, the
 * registry's cause and next step, and a park's question and framed decision.
 */
import { describe, expect, test } from "bun:test";
import {
  CONCLUDED_MAX,
  checkClosingReport,
  type ClosingReport,
  STEP_MAX,
} from "../../../packages/harness/src/shared/closing-report.ts";
import {
  openSecretScope,
  rememberSecret,
} from "../../../plugin/shared/credentials.ts";
import type { ParkedDecision } from "../../../plugin/shared/decisions/park.ts";
import { driverRuntime } from "../../../packages/harness/src/skills/drive-pr/lib/driver/runtime.ts";
import {
  composeConcluded,
  composeDriverReport,
  cutTo,
  writeClosingReport,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/closing-report.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { parkRecord } from "./park-record-fixture.ts";

const chars = (text: string) => [...text].length;

function roundReport(concluded: string): ClosingReport {
  return {
    schema: "closing-report/v1",
    concluded,
    question: "Should the round's own question reach the report?",
    suggested_next: { step: "Run another round.", owner: "line" },
    cause: "scope",
  };
}

function parked(
  ...items: { reason: string; decision?: ParkedDecision }[]
): DriveState {
  return {
    ...freshState(999),
    parked: items.map((item, i) => ({
      key: `PRRT_${i}`,
      kind: "thread" as const,
      round: 2,
      ...item,
    })),
  };
}

const decision = (question: string) =>
  JSON.parse(parkRecord(question)) as ParkedDecision;

describe("the closing report's concluded", () => {
  test("is the stop's text, then the last round's conclusion", () => {
    expect(
      composeConcluded("PR #1's drive stalled (exit 14)", "Fixed one thread."),
    ).toBe("PR #1's drive stalled (exit 14) Last round: Fixed one thread.");
  });

  test("cuts the round's conclusion to the room the stop leaves", () => {
    const stop = "s".repeat(400);
    const out = composeConcluded(stop, "r".repeat(400));
    expect(chars(out)).toBe(CONCLUDED_MAX);
    expect(out.startsWith(`${stop} Last round: r`)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
  });

  test("keeps the stop's text whole and leaves the round out when no room is left", () => {
    const stop = "s".repeat(CONCLUDED_MAX - 13);
    expect(composeConcluded(stop, "the round")).toBe(stop);
    expect(composeConcluded("s".repeat(CONCLUDED_MAX), "the round")).toBe(
      "s".repeat(CONCLUDED_MAX),
    );
  });

  test("cuts the stop's own text to the limit when it alone exceeds it", () => {
    const out = composeConcluded("s".repeat(CONCLUDED_MAX + 50), "the round");
    expect(chars(out)).toBe(CONCLUDED_MAX);
    expect(out.endsWith("…")).toBe(true);
    expect(out).not.toContain("Last round");
  });

  test("counts characters, not bytes", () => {
    const stop = "é".repeat(500);
    const out = composeConcluded(stop, "ü".repeat(500));
    expect(chars(out)).toBe(CONCLUDED_MAX);
    expect(cutTo("ab", 1)).toBe("…");
    expect(cutTo("ab", 2)).toBe("ab");
  });

  test("is the stop's text alone with no round report", () => {
    expect(composeConcluded("stopped", null)).toBe("stopped");
    expect(composeConcluded("stopped", "  ")).toBe("stopped");
  });
});

describe("the driver's closing report", () => {
  test("names the pages a check-runs listing read before it was cut short", () => {
    driverRuntime.stopListingPages = 14;
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.CHECK_RUNS_UNREADABLE,
        state: null,
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.concluded).toContain("after 14 page(s)");
      expect(report.cause).toBe("tool-failed");
      expect(report.suggested_next?.owner).toBe("line");
    } finally {
      driverRuntime.stopListingPages = null;
    }
  });

  test("says a pass failure's usage-limit scan was cut short, and does not read it as a tool failure", () => {
    driverRuntime.quotaScanTruncated = ["claude"];
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.INDETERMINATE,
        state: null,
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.concluded).toContain(
        "usage-limit scan of the pass's claude transcripts was cut short",
      );
      expect(report.cause).toBe("unknown");
      expect(report.suggested_next?.step).toContain("usage-limit notice");
      expect(report.suggested_next?.act).toBe("Investigate");

      // Another stop is not that failure, whatever the last scan said.
      const converged = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.CONVERGED,
        state: null,
        round: null,
      });
      expect(converged.concluded).not.toContain("usage-limit scan");
    } finally {
      driverRuntime.quotaScanTruncated = [];
    }
    const plain = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.INDETERMINATE,
      state: null,
      round: null,
    });
    expect(plain.cause).toBe("tool-failed");
    expect(plain.concluded).not.toContain("usage-limit scan");
  });

  test("preserves a person-owned next step, for a probe failure and a Ready transition failure", () => {
    for (const probe of [
      { state: "INDETERMINATE", reason: "the probe's helper failed" },
      {
        state: "READY_FAILURE_CI_HOLD",
        reason: "the CI hold could not be released",
      },
    ]) {
      driverRuntime.stopProbe = {
        code: DRIVE_EXIT.INDETERMINATE,
        failure: "tool",
        ...probe,
      };
      try {
        const report = composeDriverReport({
          pr: "42",
          code: DRIVE_EXIT.INDETERMINATE,
          state: null,
          round: null,
        });
        expect(report.cause).toBe("tool-failed");
        expect(report.suggested_next?.owner).toBe("person");
        expect(report.suggested_next?.step).not.toContain("re-drives");
        expect(report.retry_safe).toBeUndefined();
      } finally {
        driverRuntime.stopProbe = null;
      }
    }
  });

  test("advertises the line re-drive only for a retry-safe tool failure", () => {
    driverRuntime.stopProbe = {
      code: DRIVE_EXIT.INDETERMINATE,
      state: "FINAL_CI_FAILURE",
      reason: "read CI retry policy: the setting could not be read",
      failure: "tool",
      retrySafe: true,
    };
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.INDETERMINATE,
        state: null,
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.cause).toBe("tool-failed");
      expect(report.retry_safe).toBe(true);
      expect(report.suggested_next).toEqual({
        step: "The line re-drives this retry-safe tool failure once for the current head.",
        owner: "line",
      });
    } finally {
      driverRuntime.stopProbe = null;
    }
  });

  test("takes the cause and the next step from the registry's entry for the exit", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.CONVERGED,
      state: null,
      round: null,
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.concluded).toStartWith("PR #42's drive converged");
    expect(report.cause).toBeUndefined();
    expect(report.suggested_next).toEqual({
      step: "Merge the pull request once its required checks pass.",
      owner: "person",
      act: "Merge",
    });
    expect(report.evidence).toEqual(["pr:#42"]);

    const stalled = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.STALLED,
      state: null,
      round: roundReport(
        "Stood down: the reviewer's finding asks for a schema.",
      ),
    });
    expect(stalled.cause).toBe("unknown");
    expect(stalled.concluded).toBe(
      "PR #42's drive stalled: its passes changed nothing (exit 14) Last round: Stood down: the reviewer's finding asks for a schema.",
    );
  });

  test("never takes a question, a decision or a cause from a round report", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.MAX_ROUNDS,
      state: parked({ reason: "Which release?" }),
      round: roundReport("Answered two threads."),
    });
    expect(report.question).toBeUndefined();
    expect(report.decision).toBeUndefined();
    expect(report.cause).toBe("deadline");
  });

  test("names an exit the registry does not hold as unknown, for a person to investigate", () => {
    const report = composeDriverReport({
      pr: "42",
      code: 77,
      state: null,
      round: null,
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.cause).toBe("unknown");
    expect(report.suggested_next.owner).toBe("person");
    expect(report.suggested_next.act).toBe("Investigate");
    expect(report.concluded).toContain("exit 77");
  });

  test("at a park, copies the first parked item's question and framed decision, naming how many more wait", () => {
    const first = decision("Keep the old field name?");
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.HITL_PARKED,
      state: parked(
        { reason: "Keep the old field name?", decision: first },
        {
          reason: "Split the module?",
          decision: decision("Split the module?"),
        },
        { reason: "Rename the flag?" },
      ),
      round: null,
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.question).toBe("Keep the old field name?");
    expect(report.decision).toEqual(first);
    expect(report.cause).toBe("needs-person");
    expect(report.suggested_next.act).toBe("Decide");
    expect(report.concluded).toBe(
      "PR #42 parked: Keep the old field name? (and 2 more decisions)",
    );
  });

  test("at a park, retains the status probe before a long parked-decision summary", () => {
    driverRuntime.stopProbe = {
      code: DRIVE_EXIT.HITL_PARKED,
      state: "HITL_PARKED",
      reason: "the public API choice needs a person",
    };
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.HITL_PARKED,
        state: parked({ reason: "x".repeat(3000) }),
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.concluded).toContain("HITL_PARKED");
      expect(report.concluded).toContain(
        "the public API choice needs a person",
      );
    } finally {
      driverRuntime.stopProbe = null;
    }
  });

  test("at a park without a framed decision, asks the parked item's reason as a question", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.HITL_PARKED,
      state: parked({ reason: "The finding asks for a new public API." }),
      round: null,
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.decision).toBeUndefined();
    expect(report.question).toBe(
      "What is the decision on thread PRRT_0: The finding asks for a new public API?",
    );
  });

  test("a park whose question is too long still passes the check, its question cut", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.HITL_PARKED,
      state: parked({ reason: "x".repeat(3000) }),
      round: roundReport("y".repeat(700)),
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(chars(report.concluded)).toBe(CONCLUDED_MAX);
    expect(report.question?.endsWith("?")).toBe(true);
    expect(chars(report.question ?? "")).toBeLessThanOrEqual(1000);
  });

  test("a stop that parks nothing writes neither a question nor a decision", () => {
    for (const code of [
      DRIVE_EXIT.CONVERGED,
      DRIVE_EXIT.STALLED,
      DRIVE_EXIT.QUOTA_PARKED,
    ]) {
      const report = composeDriverReport({
        pr: "42",
        code,
        state: parked({
          reason: "Which release?",
          decision: decision("Which release?"),
        }),
        round: null,
      });
      expect(report.question).toBeUndefined();
      expect(report.decision).toBeUndefined();
    }
  });

  test("a quota park on a refused sign-in asks a person to sign the account in, not the line to wait out a reset", () => {
    const refused: DriveState = {
      ...freshState(42),
      quotaPark: {
        vendor: "claude",
        window: "unauthorized",
        resetAt: null,
        at: "2026-11-02T10:00:00Z",
      },
    };
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.QUOTA_PARKED,
      state: refused,
      round: null,
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.concluded).toContain(
      "claude's refused sign-in or credential",
    );
    expect(report.concluded).not.toContain("resets");
    expect(report.cause).toBe("needs-person");
    expect(report.suggested_next?.owner).toBe("person");
    expect(report.suggested_next?.act).toBe("Do");
    expect(report.suggested_next?.step).toContain("Sign the account in again");
    // A usage-limit park keeps the registry's default: the line waits out
    // the reset.
    const usage: DriveState = {
      ...freshState(42),
      quotaPark: {
        vendor: "claude",
        window: "7d",
        resetAt: "2026-11-04T10:00:00Z",
        at: "2026-11-02T10:00:00Z",
      },
    };
    const usageReport = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.QUOTA_PARKED,
      state: usage,
      round: null,
    });
    expect(usageReport.cause).toBe("usage-limit");
    expect(usageReport.suggested_next?.owner).toBe("line");
    expect(usageReport.concluded).toContain("7d-window usage limit");
  });

  test("reports a recorded circuit stop as a person's stop, not a tool failure", () => {
    const toolFailure = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.INDETERMINATE,
      state: null,
      round: null,
    });
    for (const personStop of [
      { park: "divergence-stop", choice: "Finish by hand" },
      { park: "round-ceiling", choice: "a free answer" },
    ] as const) {
      driverRuntime.personStop = personStop;
      try {
        const report = composeDriverReport({
          pr: "42",
          code: DRIVE_EXIT.INDETERMINATE,
          state: null,
          round: roundReport("Fixed one thread."),
        });
        expect(checkClosingReport(report)).toEqual([]);
        expect(report.person_stop).toEqual(personStop);
        expect(report.cause).toBe("needs-person");
        expect(report.concluded).not.toContain(toolFailure.concluded);
        expect(report.concluded).toStartWith(
          `PR #42's drive stopped by a person: the ${personStop.park} park was answered with ${personStop.choice}`,
        );
        expect(report.suggested_next).toEqual({
          step: expect.stringContaining(personStop.park),
          owner: "person",
          act: "Do",
        });
        expect(report.suggested_next.step).toContain(personStop.choice);
        expect(report.suggested_next.step).toContain(
          `\`answer ${personStop.park}:\` comment on the pull request`,
        );
        expect(report.suggested_next.step).toContain("42 --past-ceiling");
        expect(report.suggested_next.step).not.toBe(
          toolFailure.suggested_next.step,
        );
      } finally {
        driverRuntime.personStop = null;
      }
    }
  });

  test("keeps a person's stop within the check when the recorded answer is long", () => {
    driverRuntime.personStop = {
      park: "divergence-stop",
      choice: "c".repeat(400),
    };
    try {
      const report = composeDriverReport({
        pr: "123456",
        code: DRIVE_EXIT.INDETERMINATE,
        state: null,
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.person_stop?.park).toBe("divergence-stop");
      expect(report.suggested_next.step).toContain("ccc…");
      expect(report.suggested_next.step).toContain("123456 --past-ceiling");
    } finally {
      driverRuntime.personStop = null;
    }
  });

  test("redacts a person's recorded answer whole before cutting it to the bound", () => {
    const release = openSecretScope("person-stop-cut");
    const secret = "opaque-value-0123456789abcdef";
    rememberSecret(secret);
    driverRuntime.personStop = {
      park: "divergence-stop",
      // The secret starts inside the bound and ends past it.
      choice: `${"c".repeat(STEP_MAX - 12)} ${secret}`,
    };
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.INDETERMINATE,
        state: null,
        round: null,
      });
      expect(checkClosingReport(report)).toEqual([]);
      expect(report.person_stop?.choice).toContain("<redacted>");
      expect(JSON.stringify(report)).not.toContain("opaque");
    } finally {
      driverRuntime.personStop = null;
      release();
    }
  });

  test("keeps an exit-one tool failure's classification and next step when no circuit stop was recorded", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.INDETERMINATE,
      state: null,
      round: null,
    });
    expect(report.person_stop).toBeUndefined();
    expect(report.cause).toBe("tool-failed");
    expect(report.concluded).toBe(
      "PR #42's drive stopped on a failure; the drive's log says what failed (exit 1)",
    );
    expect(report.suggested_next).toEqual({
      step: "Read what the drive's log says failed, then re-arm the drive.",
      owner: "person",
      act: "Investigate",
    });
  });

  test("keeps a failure the driver recorded with the same exit, beside a recorded circuit stop", () => {
    driverRuntime.personStop = {
      park: "divergence-stop",
      choice: "Finish by hand",
    };
    driverRuntime.stopProbe = {
      code: DRIVE_EXIT.INDETERMINATE,
      state: "DRIVER_FAILURE",
      reason: "uncaught driver error: boom",
      failure: "tool",
    };
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.INDETERMINATE,
        state: null,
        round: null,
      });
      expect(report.person_stop).toBeUndefined();
      expect(report.cause).toBe("tool-failed");
      expect(report.concluded).toContain("uncaught driver error: boom");
      expect(report.concluded).not.toContain("stopped by a person");
      expect(report.suggested_next.act).toBe("Investigate");
    } finally {
      driverRuntime.personStop = null;
      driverRuntime.stopProbe = null;
    }
  });

  test("never reads a recorded circuit stop into another exit's report", () => {
    driverRuntime.personStop = {
      park: "divergence-stop",
      choice: "Finish by hand",
    };
    try {
      const report = composeDriverReport({
        pr: "42",
        code: DRIVE_EXIT.STALLED,
        state: null,
        round: null,
      });
      expect(report.person_stop).toBeUndefined();
      expect(report.cause).not.toBe("needs-person");
      expect(report.concluded).not.toContain("stopped by a person");
    } finally {
      driverRuntime.personStop = null;
    }
  });

  test("redacts what the stop and the round name before measuring them", () => {
    const report = composeDriverReport({
      pr: "42",
      code: DRIVE_EXIT.STALLED,
      state: null,
      round: roundReport(`Asked someone@example.com; ${"z".repeat(560)}`),
    });
    expect(checkClosingReport(report)).toEqual([]);
    expect(report.concluded).not.toContain("someone@example.com");
    expect(report.concluded).toContain("<redacted>");
    expect(chars(report.concluded)).toBeLessThanOrEqual(CONCLUDED_MAX);
  });

  test("writes nothing for a drive no wrapper named a report file for", async () => {
    // No `JIG_DRIVER_REPORT`: the function returns before it reads anything.
    await writeClosingReport("42", 0, "", {
      JIG_LAUNCH: "drive-pr 42 driver 1",
    });
    await writeClosingReport("42", 0, "", {
      JIG_DRIVER_REPORT: "/nonexistent/x",
    });
  });
});
