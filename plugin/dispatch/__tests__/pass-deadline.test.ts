/**
 * dispatch: every headless pass the dispatcher starts states the deadline its
 * wrapper enforces (the record's `passTimeoutSec`), as a duration and as an
 * end time in UTC, and says it is a backstop, not a budget. The line comes
 * after the skill's invocation, so what precedes the invocation is unchanged,
 * and a pass without a deadline carries no line.
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setSystemTime,
} from "bun:test";
import type { LaunchRecord } from "../lib/launches.ts";
import {
  followupPassArgv,
  pickupPassArgv,
  stewardPassArgv,
} from "../lib/session.ts";

/** The pinned start: every end time below is computed from it. */
const NOW = "2026-12-12T18:00:00.000Z";
/** A deadline no default uses: 1 hour 12 minutes 1 second. */
const DEADLINE_SEC = 4321;
const END = "2026-12-12T19:12:01.000Z";
const BACKSTOP = "a backstop against a stuck session, not a budget";

const base = {
  id: "20261212T180000Z-00000000",
  token: "0".repeat(32),
  repo: "owner/repo",
  vendor: "claude",
  model: null,
  effort: null,
  sessionId: null,
};

const pickup = {
  ...base,
  action: "pickup",
  pr: null,
  item: "#7",
  passTimeoutSec: DEADLINE_SEC,
} as unknown as LaunchRecord;

const batch = {
  ...pickup,
  batchItems: [
    { key: "#7", person: "someone" },
    { key: "#8", person: "someone" },
  ],
} as unknown as LaunchRecord;

const followup = {
  ...base,
  action: "followup",
  pr: 12,
  item: null,
  command: "/jig:followup",
  marker: "123",
  passTimeoutSec: DEADLINE_SEC,
} as unknown as LaunchRecord;

const steward = {
  ...base,
  action: "steward",
  pr: null,
  item: null,
  passTimeoutSec: DEADLINE_SEC,
} as unknown as LaunchRecord;

const passes: [string, (r: LaunchRecord) => string, LaunchRecord, string][] = [
  [
    "pickup",
    (r) => pickupPassArgv(r, []).at(-1) ?? "",
    pickup,
    "/jig:do-item #7",
  ],
  [
    "work-batch",
    (r) => pickupPassArgv(r, []).at(-1) ?? "",
    batch,
    "/jig:work-batch #7",
  ],
  [
    "follow-up",
    (r) => followupPassArgv(r, []).at(-1) ?? "",
    followup,
    "/jig:followup 12",
  ],
  [
    "steward",
    (r) => stewardPassArgv(r, []).at(-1) ?? "",
    steward,
    "Read the steward skill instructions at",
  ],
];

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => setSystemTime());

describe("a dispatched pass's deadline line", () => {
  for (const [name, prompt, record, invocation] of passes) {
    it(`${name}: states the enforced deadline, its end time and that it is a backstop`, () => {
      const text = prompt(record);
      const line = text.split("\n").find((l) => l.includes("deadline of"));
      expect(line).toBeDefined();
      expect(line).toContain("1 hour 12 minutes 1 second");
      expect(line).toContain(`(${DEADLINE_SEC} seconds)`);
      expect(line).toContain(`until ${END} (UTC)`);
      expect(line).toContain(BACKSTOP);
    });

    it(`${name}: puts the line after the invocation and leaves what comes before it unchanged`, () => {
      const text = prompt(record);
      const without = prompt({ ...record, passTimeoutSec: 0 } as LaunchRecord);
      const at = text.indexOf(invocation);
      expect(at).toBeGreaterThanOrEqual(0);
      expect(text.indexOf("deadline of")).toBeGreaterThan(at);
      const invocationEnd = text.indexOf("\n", at);
      expect(text.slice(0, invocationEnd)).toBe(
        without.slice(0, without.indexOf("\n", at)),
      );
    });

    it(`${name}: carries no line without a deadline`, () => {
      const withDeadline = prompt(record);
      for (const passTimeoutSec of [0, undefined, null]) {
        const text = prompt({ ...record, passTimeoutSec } as LaunchRecord);
        expect(text).not.toContain("deadline of");
        expect(text).not.toBe(withDeadline);
        expect(withDeadline.length).toBeGreaterThan(text.length);
      }
    });
  }
});
