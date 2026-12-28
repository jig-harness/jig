import { describe, expect, test } from "bun:test";
import { parseMs } from "../../../plugin/shared/time.ts";
import { checkGrades, type ItemGrade, storedGrades } from "./grades.ts";
import { buildPacket } from "./packet.ts";
import { pair, WORKED, WORKED_STUDY } from "./test-worked-packet.ts";

const GRADER = "An Example Person";
const { packet, key } = buildPacket(WORKED_STUDY, WORKED);
const NOW = parseMs("2026-12-20T00:00:00Z");
/** When the packet the worked example builds was made. */
const PACKET_AT = parseMs("2026-12-19T09:00:00Z");

const confirmed = ({ item }: { item: string }): ItemGrade => ({
  item,
  verdict: "confirmed",
  evidence: ["the two commits"],
});

/** A whole file of grades for the worked packet, with `over` in place of its own fields. */
const file = (over: object = {}) => ({
  version: 1,
  packet: packet.digest,
  grader: GRADER,
  produced_neither_report: true,
  started_at: "2026-12-19T10:00:00Z",
  finished_at: "2026-12-19T11:00:00Z",
  minutes: 45,
  observations: packet.observations.map(confirmed),
  recommendations: packet.recommendations.map(confirmed),
  ...over,
});

/** What becomes of the file: `taken`, or the code and reason it is refused with. */
function said(over: object = {}, against = key): string {
  const read = checkGrades(file(over), against, GRADER, NOW, PACKET_AT);
  return read.ok ? "taken" : `${read.failure.code}: ${read.failure.reason}`;
}

const first = packet.recommendations[0] as { item: string };
/** The worked recommendations, the first one's grade replaced. */
const firstAs = (grade: Partial<ItemGrade>) => ({
  recommendations: packet.recommendations.map((one, at) =>
    at === 0 ? { ...confirmed(one), ...grade } : confirmed(one),
  ),
});

describe("the grades of a packet", () => {
  test("are taken when each item has one, their times written one way", () => {
    expect(said()).toBe("taken");
    const read = checkGrades(file(), key, GRADER, NOW, PACKET_AT);
    expect(read).toMatchObject({
      ok: true,
      value: { started_at: "2026-12-19T10:00:00.000Z" },
    });
  });

  test("are refused with one missing, one too many and one twice", () => {
    const { recommendations } = file();
    expect(said({ recommendations: recommendations.slice(1) })).toBe(
      `incomplete-grades: 1 without a grade: ${first.item}`,
    );
    const stranger = confirmed({ item: "r-0000000000000000" });
    expect(said({ recommendations: [...recommendations, stranger] })).toContain(
      "is no item of this list",
    );
    expect(
      said({ recommendations: [...recommendations, recommendations[0]] }),
    ).toContain("is graded twice");
  });

  test("are refused for another packet, or from another person", () => {
    expect(said({ packet: "0".repeat(64) })).toStartWith("other-packet");
    expect(said({ grader: "Somebody Else" })).toStartWith("other-grader");
  });

  test("need the grader's word that they wrote neither report", () => {
    expect(said({ produced_neither_report: false })).toStartWith(
      "invalid-grades",
    );
  });

  test("need evidence for what they settle and a reason for what they do not", () => {
    expect(said(firstAs({ evidence: [] }))).toContain("names no evidence");
    expect(said(firstAs({ verdict: "refuted", evidence: [] }))).toContain(
      "names no evidence",
    );
    expect(said(firstAs({ evidence: [" "] }))).not.toBe("taken");
    expect(
      said(
        firstAs({ verdict: "refuted", evidence: ["the two commits", "\t"] }),
      ),
    ).not.toBe("taken");
    const unknown: Partial<ItemGrade> = { verdict: "unknown", evidence: [] };
    expect(said(firstAs(unknown))).toContain("gives no reason");
    expect(said(firstAs({ ...unknown, reason: "   " }))).not.toBe("taken");
    expect(said(firstAs({ ...unknown, reason: "No run is on record." }))).toBe(
      "taken",
    );
  });

  test("cannot end before they start, start before the packet was made, later than now, or take longer than the time between", () => {
    expect(said({ finished_at: "2026-12-19T09:00:00Z" })).toContain(
      "finished before it started",
    );
    expect(
      said({
        started_at: "2026-12-18T23:00:00Z",
        finished_at: "2026-12-19T01:00:00Z",
      }),
    ).toContain("started before the packet it grades was made");
    expect(said({ finished_at: "2026-12-21T00:00:00Z" })).toContain(
      "in the future",
    );
    expect(said({ minutes: 61 })).toContain("more than lie between");
    expect(said({ started_at: "yesterday" })).toContain("must be instants");
  });
});

describe("a recommendation that is the same as another", () => {
  // Two pieces of advice for one cause, and one for another cause.
  const advice = (id: string, cause: string, recommendation: string) => ({
    id,
    kind: "full-suite",
    scope: "services/example",
    cause,
    evidence: ["changed_paths"],
    claim: `Something is wrong with ${cause}.`,
    recommendation,
  });
  const found = [
    advice("X", "missing-test-owner", "Assign an owner."),
    advice("Y", "missing-test-owner", "Name who owns the tests."),
    advice("Z", "missing-test", "Restore the test."),
  ];
  const own = buildPacket(WORKED_STUDY, [
    pair(
      "S",
      found.map((one) => [one, "confirm"] as const),
    ),
  ]);
  const itemOf = (recommendation: string): string =>
    own.packet.recommendations.find(
      (one) => one.recommendation === recommendation,
    )?.item ?? "";
  const [assign, name, restore] = found.map((one) =>
    itemOf(one.recommendation),
  ) as [string, string, string];

  const same = (grades: Record<string, Partial<ItemGrade>>) =>
    said(
      {
        packet: own.packet.digest,
        observations: own.packet.observations.map(confirmed),
        recommendations: own.packet.recommendations.map((one) => ({
          ...confirmed(one),
          ...grades[one.item],
        })),
      },
      own.key,
    );

  test("names one of its own group, graded alike, that names none itself", () => {
    expect(same({ [name]: { same_as: assign } })).toBe("taken");
    expect(same({ [restore]: { same_as: assign } })).toContain(
      "different causes",
    );
    expect(same({ [name]: { same_as: name } })).toContain("no other item");
    expect(
      same({ [name]: { same_as: assign }, [assign]: { same_as: name } }),
    ).toContain("which itself names another");
    expect(same({ [name]: { same_as: assign, verdict: "refuted" } })).toContain(
      "graded differently",
    );
  });

  test("is no observation", () => {
    const [, other] = packet.observations;
    const observations = packet.observations.map((one, at) =>
      at === 0 ? { ...confirmed(one), same_as: other?.item } : confirmed(one),
    );
    expect(said({ observations })).toContain("only a recommendation");
  });
});

describe("the grades kept apart from the grader's text", () => {
  test("leave the durable verdicts without evidence or reasons and sanitize the text", () => {
    const read = checkGrades(
      file({
        observations: packet.observations.map((one) => ({
          ...confirmed(one),
          evidence: ["at /home/example and by somebody@example.com"],
        })),
        recommendations: packet.recommendations.map((one) => ({
          ...confirmed(one),
          evidence: ["the two commits"],
          reason: undefined,
        })),
      }),
      key,
      GRADER,
      NOW,
      PACKET_AT,
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const stored = storedGrades(read.value, {
      version: 1,
      exact: ["/home/example"],
    });
    expect(stored.grades.observations[0]).toEqual({
      item: (packet.observations[0] as { item: string }).item,
      verdict: "confirmed",
    });
    expect(stored.grades.digest).toMatch(/^[0-9a-f]{64}$/);
    const text = stored.texts.observations[0]?.evidence[0] ?? "";
    expect(text).not.toContain("/home/example");
    expect(text).not.toContain("somebody@example.com");
    expect(text).toContain("<redacted>");
  });

  test("give the same durable verdicts and digest for the same sanitized grades", () => {
    const read = checkGrades(file(), key, GRADER, NOW, PACKET_AT);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const policy = { version: 1 as const, exact: [] };
    const first = storedGrades(read.value, policy);
    const second = storedGrades(read.value, policy);
    expect(second).toEqual(first);
  });
});
