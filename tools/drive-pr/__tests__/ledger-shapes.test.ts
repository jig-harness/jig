import { expect, test } from "bun:test";
import { matches, s } from "../../../plugin/shared/shapes.ts";
import { ledgerPayloadFields } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-shapes.ts";
import {
  ledgerFromState,
  renderLedger,
  parseLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { freshState } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import { markerText } from "../../../plugin/shared/records/envelope.ts";

/** The payload shape of a ledger at `version`. */
function payloadShape(version: number) {
  return s.object(ledgerPayloadFields(version));
}

/** The shape this test's ledgers are written at. */
const V2_PAYLOAD_SHAPE = payloadShape(2);

function ledger() {
  return ledgerFromState(freshState(12), {
    generation: 1,
    driver: {
      actor: "tree",
      clone: "clone",
      heartbeat: "2026-01-01T00:00:00.000Z",
      state: "running",
    },
    narrative: ["context"],
    claims: [],
  });
}

test("the ledger writer emits the declared payload shape", () => {
  const rendered = renderLedger(ledger());
  expect("body" in rendered).toBe(true);
  if (!("body" in rendered)) return;
  const text = markerText(rendered.body, "drive-pr-ledger-data");
  expect(text.ok).toBe(true);
  if (!text.ok) return;
  const value: unknown = JSON.parse(text.value);
  expect(matches(V2_PAYLOAD_SHAPE, value)).toBe(true);
  expect(parseLedger(rendered.body)?.kind).toBe("ledger");
});

test("the ledger description rejects damaged nested held items and driver fields", () => {
  const valid = ledger();
  for (const bad of [
    { ...valid, generation: 0 },
    { ...valid, held: [{ key: "key", kind: "thread", round: 0, actor: 1 }] },
    { ...valid, driver: { ...valid.driver, state: "unknown" } },
    { ...valid, claims: [{ id: "1", clone: "clone", generation: 1 }] },
    { ...valid, narrative: [1] },
  ])
    expect(matches(V2_PAYLOAD_SHAPE, bad)).toBe(false);
});

test("the ledger shape preserves legacy optional fields and unconstrained quota park objects", () => {
  const {
    events: _e,
    ciActions: _c,
    rulings: _r,
    resolvedParks: _p,
    roundPaths: _rp,
    churnAckRound: _ca,
    ...legacy
  } = ledger();
  expect(matches(V2_PAYLOAD_SHAPE, legacy)).toBe(true);
  expect(matches(V2_PAYLOAD_SHAPE, { ...legacy, quotaPark: {} })).toBe(true);
});

test("a parked person is any GitHub login, an Enterprise Managed User's included", () => {
  const parked = (person: string) => ({
    ...ledger(),
    parked: [{ key: "t1", kind: "thread", reason: "why", round: 1, person }],
  });
  const read = (person: string) => {
    const rendered = renderLedger(parked(person) as ReturnType<typeof ledger>);
    if (!("body" in rendered)) throw new Error("the ledger did not render");
    return parseLedger(rendered.body);
  };
  const readStrict = (person: string) => {
    const rendered = renderLedger({
      ...parked(person),
      parked: [{ key: "t1", kind: "thread", reason: "why", round: 1, person }],
    } as ReturnType<typeof ledger>);
    if (!("body" in rendered)) throw new Error("the ledger did not render");
    return parseLedger(
      rendered.body
        .replaceAll('"ledgerVersion":2', '"ledgerVersion":4')
        .replaceAll('"ledgerVersion":3', '"ledgerVersion":4')
        .replaceAll('"v":2', '"v":4')
        .replaceAll('"v":3', '"v":4'),
    );
  };
  const readLegacy = (person: string) => {
    const rendered = renderLedger({
      ...parked(person),
      parked: [{ key: "t1", kind: "thread", reason: "why", round: 1, person }],
    } as ReturnType<typeof ledger>);
    if (!("body" in rendered)) throw new Error("the ledger did not render");
    return parseLedger(
      rendered.body
        .replaceAll('"ledgerVersion":3', '"ledgerVersion":2')
        .replaceAll('"v":3', '"v":2'),
    );
  };
  const readHistoricalV3 = (person: string) => {
    const rendered = renderLedger({
      ...parked(person),
      parked: [{ key: "t1", kind: "thread", reason: "why", round: 1, person }],
    } as ReturnType<typeof ledger>);
    if (!("body" in rendered)) throw new Error("the ledger did not render");
    return parseLedger(
      rendered.body
        .replaceAll('"ledgerVersion":2', '"ledgerVersion":3')
        .replaceAll('"v":2', '"v":3'),
    );
  };
  for (const person of ["mona_acme", "Mona_ACME", "review-bot[bot]"]) {
    expect(
      matches(payloadShape(4), { ...parked(person), ledgerVersion: 4 }),
    ).toBe(true);
    const got = read(person);
    expect(got?.kind).toBe("ledger");
    if (got?.kind === "ledger")
      expect(got.ledger.parked[0]?.person).toBe(person);
  }
  for (const person of [
    "@mona_acme",
    "mona acme",
    "org/team",
    "",
    "_mona",
    "a".repeat(40),
  ]) {
    expect(matches(payloadShape(4), parked(person))).toBe(false);
    expect(read(person)?.kind).toBe("malformed");
  }
  for (const person of ["mona-", "mona--lisa_acme"])
    expect(readStrict(person)?.kind).toBe("malformed");
  for (const person of ["mona-", "mona--lisa_acme"])
    expect(readLegacy(person)?.kind).toBe("ledger");
  for (const person of ["mona-", "mona--lisa_acme"])
    expect(readHistoricalV3(person)?.kind).toBe("ledger");
});

test("a ledger carrying legacy and managed recipients selects historical version 3", () => {
  const rendered = renderLedger({
    ...ledger(),
    ledgerVersion: 3,
    parked: [
      {
        key: "legacy",
        kind: "thread",
        reason: "why",
        round: 1,
        person: "mona--lisa_acme",
      },
      {
        key: "managed",
        kind: "thread",
        reason: "why",
        round: 1,
        person: "mona_acme",
      },
    ],
  });
  expect("body" in rendered).toBe(true);
  if (!("body" in rendered)) return;
  expect(rendered.ledger.ledgerVersion).toBe(3);
  const data = markerText(rendered.body, "drive-pr-ledger-data");
  expect(data.ok).toBe(true);
  if (!data.ok) return;
  expect(matches(payloadShape(3), JSON.parse(data.value))).toBe(true);
  expect(parseLedger(rendered.body)?.kind).toBe("ledger");
});

test("a managed recipient with a legacy basename selects version 3", () => {
  for (const person of [`${"a".repeat(39)}_acme`]) {
    const rendered = renderLedger({
      ...ledger(),
      parked: [
        { key: "legacy", kind: "thread", reason: "why", round: 1, person },
      ],
    });
    expect("body" in rendered).toBe(true);
    if (!("body" in rendered)) continue;
    expect(rendered.ledger.ledgerVersion).toBe(3);
    const data = markerText(rendered.body, "drive-pr-ledger-data");
    expect(data.ok).toBe(true);
    if (!data.ok) continue;
    expect(matches(payloadShape(3), JSON.parse(data.value))).toBe(true);
    expect(parseLedger(rendered.body)?.kind).toBe("ledger");
  }
});

test("a legacy bot basename selects version 2", () => {
  const person = `${"a".repeat(39)}[bot]`;
  const rendered = renderLedger({
    ...ledger(),
    parked: [
      { key: "legacy", kind: "thread", reason: "why", round: 1, person },
    ],
  });
  expect("body" in rendered).toBe(true);
  if (!("body" in rendered)) return;
  expect(rendered.ledger.ledgerVersion).toBe(2);
  expect(parseLedger(rendered.body)?.kind).toBe("ledger");
});

test("a parked managed person uses the narrowed ledger grammar", () => {
  const l = {
    ...ledger(),
    parked: [
      {
        key: "t1",
        kind: "thread" as const,
        reason: "why",
        round: 1,
        person: "mona_acme",
      },
    ],
  };
  const rendered = renderLedger(l);
  if (!("body" in rendered)) throw new Error("the ledger did not render");
  expect(rendered.ledger.ledgerVersion).toBe(4);
  const v4 = parseLedger(rendered.body);
  expect(v4?.kind).toBe("ledger");
  if (v4?.kind === "ledger")
    expect(v4.ledger.parked[0]?.person).toBe("mona_acme");
  const data = markerText(rendered.body, "drive-pr-ledger-data");
  if (!data.ok) throw new Error(data.failure.reason);
  const enveloped = JSON.parse(data.value) as Record<string, unknown>;
  const {
    kind: _k,
    v: _v,
    key: _key,
    writer: _w,
    at: _at,
    ...payload
  } = enveloped;
  const body = (json: unknown) =>
    rendered.body.replace(data.value, JSON.stringify(json));
  for (const version of [1, 2, 3]) {
    for (const json of [
      { ...enveloped, v: version, ledgerVersion: version },
      { ...payload, ledgerVersion: version },
    ]) {
      const read = parseLedger(body(json));
      expect(read?.kind).toBe("ledger");
    }
    expect(matches(payloadShape(version), l)).toBe(true);
    const handle = parseLedger(
      body({
        ...enveloped,
        v: version,
        ledgerVersion: version,
        parked: [{ ...l.parked[0], person: "mona" }],
      }),
    );
    expect(handle?.kind).toBe("ledger");
  }
  expect(parseLedger(body({ ...payload, ledgerVersion: 3 }))?.kind).toBe(
    "ledger",
  );
});

test("an existing v3 ledger with a strict managed recipient remains v3", () => {
  const rendered = renderLedger({
    ...ledger(),
    ledgerVersion: 3,
    parked: [
      {
        key: "t1",
        kind: "thread",
        reason: "why",
        round: 1,
        person: "mona_acme",
      },
    ],
  });
  expect("body" in rendered).toBe(true);
  if (!("body" in rendered)) return;
  expect(rendered.ledger.ledgerVersion).toBe(3);
  const data = markerText(rendered.body, "drive-pr-ledger-data");
  expect(data.ok).toBe(true);
  if (!data.ok) return;
  expect(matches(payloadShape(3), JSON.parse(data.value))).toBe(true);
  expect(parseLedger(rendered.body)?.kind).toBe("ledger");
});
