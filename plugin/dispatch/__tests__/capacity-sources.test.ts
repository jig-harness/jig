/**
 * What `jig dispatch capacity` joins beside the session files: the usage
 * windows the dispatcher keeps for a provider account, and an external
 * reviewer's review-usage exports.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { validateSnapshot } from "../../shared/capacity/validate.ts";
import { isoFromMs } from "../../shared/time.ts";
import { collectCapacity } from "../lib/capacity-collect.ts";
import {
  HOUR,
  DAY,
  NOW,
  removeWorlds,
  writeUsageReading,
  world,
  machineOf,
  reviewDb,
  collect,
  record,
} from "./capacity-fixtures.ts";

afterEach(removeWorlds);

describe("what the report reads beside the session files", () => {
  it("counts an epic acceptance launch and reads snapshots from before the stage", () => {
    const w = world();
    record(w, {
      id: "epic-accept-1",
      action: "epic-accept",
      item: "#14",
      endedAt: isoFromMs(NOW - HOUR),
    });
    const read = collect(w);
    if (!read.ok) throw new Error(read.failure.reason);
    const report = read.value;
    expect(report.stages).toContainEqual(
      expect.objectContaining({ stage: "epic-accept", launches: 1 }),
    );
    expect(validateSnapshot(report).ok).toBe(true);
    expect(
      validateSnapshot({
        ...report,
        stages: report.stages.filter((stage) => stage.stage !== "epic-accept"),
      }).ok,
    ).toBe(true);
  });

  it("carries the usage windows the dispatcher kept for a provider account, and no weekly estimate without its sessions", () => {
    const w = world();
    const machine = machineOf(w);
    if (machine === null) throw new Error("no machine file");
    const identity = "provider:opencode-go:fingerprint";
    const go = {
      ...machine.accounts[0],
      name: "go",
      vendor: "opencode",
      identity,
      configDir: join(w.home, "go"),
      provider: { provider: "opencode-go" },
    } as unknown as (typeof machine.accounts)[number];
    const window = (percent: number, hours: number) => ({
      status: "ok",
      percent,
      resetsAt: isoFromMs(NOW + hours * HOUR),
    });
    writeUsageReading(w, identity, isoFromMs(NOW - HOUR), {
      rolling: window(20, 3),
      weekly: window(30, 150),
      monthly: window(40, 400),
    });
    const read = collectCapacity({
      days: 14,
      root: w.root,
      nowMs: NOW,
      machine: { ...machine, accounts: [...machine.accounts, go] },
    });
    if (!read.ok) throw new Error(read.failure.reason);
    const quota = read.value.accounts[2]?.quota;
    expect(quota?.reading?.observedAt).toBe(isoFromMs(NOW - HOUR));
    expect(
      quota?.reading?.windows.map((x) => [
        x.name,
        x.usedPercent,
        x.windowMinutes,
      ]),
    ).toEqual([
      ["rolling", 20, 300],
      ["weekly", 30, 10_080],
      ["monthly", 40, null],
    ]);
    expect(quota?.spentInWindow).toBeNull();
    expect(quota?.spendGap).toBe("no-sessions");
  });

  it("takes no kept usage window that has reset, predates the report or has no readable time", () => {
    const w = world();
    const machine = machineOf(w);
    if (machine === null) throw new Error("no machine file");
    const identity = "provider:opencode-go:fingerprint";
    const go = {
      ...machine.accounts[0],
      name: "go",
      vendor: "opencode",
      identity,
      configDir: join(w.home, "go"),
      provider: { provider: "opencode-go" },
    } as unknown as (typeof machine.accounts)[number];
    const reading = (readAt: string, resets: number[]) => {
      const [rolling, weekly, monthly] = resets.map((hours) => ({
        status: "ok",
        percent: 100,
        resetsAt: isoFromMs(NOW + hours * HOUR),
      }));
      writeUsageReading(w, identity, readAt, { rolling, weekly, monthly });
      const read = collectCapacity({
        days: 14,
        root: w.root,
        nowMs: NOW,
        machine: { ...machine, accounts: [...machine.accounts, go] },
      });
      if (!read.ok) throw new Error(read.failure.reason);
      return read.value.accounts[2]?.quota.reading ?? null;
    };
    expect(reading("garbage", [3, 50, 400])).toBeNull();
    expect(reading("", [3, 50, 400])).toBeNull();
    expect(reading(isoFromMs(NOW - 20 * DAY), [3, 50, 400])).toBeNull();
    expect(reading(isoFromMs(NOW - HOUR), [-3, -2, -1])).toBeNull();
    expect(
      reading(isoFromMs(NOW - HOUR), [-3, 50, 400])?.windows.map((x) => x.name),
    ).toEqual(["weekly", "monthly"]);
  });

  it("joins every review-usage export given as the ai-review stage, a review counted once", () => {
    const w = world();
    const first = reviewDb(
      join(w.home, "first.db"),
      [
        [
          "r1",
          isoFromMs(NOW - HOUR),
          "base",
          "claude-sonnet-5-5",
          10,
          0,
          90,
          5,
          0,
        ],
        ["r1", isoFromMs(NOW - HOUR), "base", "gpt-5.6-terra", 10, 0, 0, 5, 2],
        [
          "r2",
          isoFromMs(NOW - HOUR),
          "high_risk",
          "claude-opus-5-5",
          1,
          1,
          1,
          1,
          1,
        ],
        // Outside the window.
        [
          "r0",
          isoFromMs(NOW - 2 * DAY),
          "base",
          "claude-sonnet-5-5",
          1,
          1,
          1,
          1,
          1,
        ],
      ],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "reviewer-one"],
      ],
    );
    const second = reviewDb(join(w.home, "second.db"), [
      ["r1", isoFromMs(NOW - HOUR), "base", "claude-sonnet-5-5", 4, 0, 0, 1, 0],
    ]);
    const read = collect(w, [first, second]);
    if (!read.ok) throw new Error(read.failure.reason);
    expect(read.value.reviewSources).toEqual([
      { source: "reviewer-one", reviews: 2, rowsLeftOut: 0 },
      { source: "review-2", reviews: 1, rowsLeftOut: 0 },
    ]);
    const review = read.value.stages.filter((s) => s.stage === "ai-review");
    expect(review.map((s) => [s.tier, s.launches])).toEqual([
      ["base", 2],
      ["high_risk", 1],
    ]);
    expect(review[0]?.tokens).toEqual({
      uncached: 24,
      cacheWrite: 0,
      cacheRead: 90,
      output: 11,
      reasoning: 2,
    });
    // Three reviews (r1 in each export, r2) for one pickup.
    expect(read.value.coupling.reviewPerPickup).toBe(3);
    expect(JSON.stringify(read.value)).not.toContain(w.home);
  });

  it("refuses an export it cannot open, one in another schema and one of an unknown version, naming the path", () => {
    const w = world();
    const missing = join(w.home, "nowhere", "review.db");
    const unreadable = collect(w, [missing]);
    expect(unreadable).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    expect(!unreadable.ok && unreadable.failure.reason).toContain(missing);
    const other = join(w.home, "other.db");
    const db = new Database(other, { create: true });
    db.exec("CREATE TABLE reviews (id TEXT)");
    db.close();
    const wrong = collect(w, [other]);
    expect(wrong).toMatchObject({
      ok: false,
      failure: { code: "wrong-schema" },
    });
    expect(!wrong.ok && wrong.failure.reason).toContain(other);
    const future = reviewDb(
      join(w.home, "future.db"),
      [],
      [
        ["schema", "jig-review-usage"],
        ["version", "2"],
      ],
    );
    const unknown = collect(w, [future]);
    expect(unknown).toMatchObject({
      ok: false,
      failure: { code: "unknown-version" },
    });
    expect(!unknown.ok && unknown.failure.reason).toContain(future);
    const text = join(w.home, "notes.db");
    writeFileSync(
      text,
      "not a database at all, just some text that is long enough",
    );
    const garbage = collect(w, [text]);
    expect(garbage).toMatchObject({ ok: false });
    expect(!garbage.ok && garbage.failure.reason).toContain(text);
  });

  it("leaves out a review row without the export's shape, and counts it", () => {
    const w = world();
    const bad = reviewDb(
      join(w.home, "times.db"),
      [
        [
          "ok",
          isoFromMs(NOW - HOUR),
          "base",
          "claude-sonnet-5-5",
          1,
          0,
          0,
          1,
          0,
        ],
        ["late", "last tuesday", "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
        ["unix", 1_796_000_000, "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
      ],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "reviewer@example.com"],
      ],
    );
    const times = collect(w, [bad]);
    expect(times.ok && times.value.reviewSources[0]).toEqual({
      source: "review-1",
      reviews: 1,
      rowsLeftOut: 2,
    });
    const path = reviewDb(join(w.home, "rows.db"), [
      ["ok", isoFromMs(NOW - HOUR), "base", "claude-sonnet-5-5", 1, 0, 0, 1, 0],
      ["bad id with spaces", isoFromMs(NOW - HOUR), "base", "m", 1, 0, 0, 1, 0],
    ]);
    const read = collect(w, [path]);
    expect(read.ok && read.value.reviewSources[0]).toEqual({
      source: "review-1",
      reviews: 1,
      rowsLeftOut: 1,
    });
  });

  it("never takes a key-shaped source name from an export", () => {
    const w = world();
    const path = reviewDb(
      join(w.home, "keyed.db"),
      [["ok", isoFromMs(NOW - HOUR), "base", "m", 1, 0, 0, 1, 0]],
      [
        ["schema", "jig-review-usage"],
        ["version", "1"],
        ["source", "AKIAIOSFODNN7EXAMPLE"],
      ],
    );
    const read = collect(w, [path]);
    expect(read.ok && read.value.reviewSources[0]?.source).toBe("review-1");
    if (!read.ok) return;
    (read.value.reviewSources[0] as { source: string }).source =
      "AKIAIOSFODNN7EXAMPLE";
    expect(validateSnapshot(read.value).ok).toBe(false);
  });
});
