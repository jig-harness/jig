/**
 * Reading the log for the study: one row per key with the later copy kept,
 * lines that are not rows counted, time order, launch times, release order,
 * and forge facts for merged, closed and still-open pull requests.
 */
import { describe, expect, it } from "bun:test";
import {
  launchMs,
  prNumber,
  readForgeFacts,
  readRows,
  releaseAtLeast,
} from "./rows.ts";
import { ended, event, HOUR, T0 } from "./test-rows.ts";

describe("readRows", () => {
  it("keeps one row per key, the later copy, in time order, and counts lines that are not rows", () => {
    const late = event({ at: T0 + HOUR, event: "held", key: "same" });
    const early = event({ at: T0, event: "nudge" });
    const refreshed = event({
      at: T0 + 2 * HOUR,
      event: "hold-ended",
      key: "same",
    });
    const read = readRows([
      `${late}\nnot json\n\n${early}`,
      `${refreshed}\n{"kind":"event"}`,
    ]);
    expect(read.rows.map((r) => r.kind === "event" && r.event)).toEqual([
      "nudge",
      "hold-ended",
    ]);
    expect(read.unreadable).toBe(2);
    expect(read.repeated).toBe(1);
    expect(read.rows[1]?.ms).toBe(T0 + 2 * HOUR);
  });

  it("places a run at its launch, its end less its duration", () => {
    const [row] = readRows([
      ended({ launch: T0, minutes: 30, stage: "pickup", target: "#1" }),
    ]).rows;
    expect(row === undefined ? null : launchMs(row)).toBe(T0);
    const [unknown] = readRows([
      ended({ launch: T0, minutes: null, stage: "pickup", target: "#1" }),
    ]).rows;
    expect(unknown === undefined ? null : launchMs(unknown)).toBe(T0);
  });
});

describe("prNumber", () => {
  it("reads a pull request target and nothing else", () => {
    expect(prNumber("PR #12")).toBe(12);
    expect(prNumber("#12")).toBeNull();
    expect(prNumber("PR #12 again")).toBeNull();
  });
});

describe("releaseAtLeast", () => {
  it("orders releases by number, and a release that does not read is not late enough", () => {
    expect(releaseAtLeast("0.314.0", "0.314.0")).toBe(true);
    expect(releaseAtLeast("0.400.1", "0.314.0")).toBe(true);
    expect(releaseAtLeast("1.0.0", "0.314.0")).toBe(true);
    expect(releaseAtLeast("0.313.9", "0.314.0")).toBe(false);
    expect(releaseAtLeast("0.99.0", "0.314.0")).toBe(false);
    expect(releaseAtLeast(undefined, "0.314.0")).toBe(false);
    expect(releaseAtLeast("next", "0.314.0")).toBe(false);
  });
});

describe("readForgeFacts", () => {
  it("reads merged, closed and open pull requests and counts lines that do not read", () => {
    const text = [
      '{"repo":"example/app","number":1,"mergedAt":"2026-02-02T01:00:00Z","closedAt":"2026-02-02T01:00:00Z"}',
      '{"repo":"example/app","number":2,"mergedAt":null,"closedAt":"2026-02-02T02:00:00Z"}',
      '{"repo":"example/app","number":3,"mergedAt":null,"closedAt":null}',
      '{"repo":"example/app","number":"4"}',
      '{"repo":"example/app","number":5,"mergedAt":"invalid","closedAt":null}',
      '{"repo":"example/app","number":6,"mergedAt":null,"closedAt":"invalid"}',
      '{"repo":"example/app","number":7,"mergedAt":"2026-02-02T01:00:00Z"}',
      "not json",
      "",
    ].join("\n");
    const read = readForgeFacts(text);
    expect(read.unreadable).toBe(5);
    expect(read.facts).toEqual([
      {
        repo: "example/app",
        number: 1,
        mergedMs: T0 + HOUR,
        closedMs: T0 + HOUR,
      },
      {
        repo: "example/app",
        number: 2,
        mergedMs: null,
        closedMs: T0 + 2 * HOUR,
      },
      { repo: "example/app", number: 3, mergedMs: null, closedMs: null },
    ]);
  });
});
