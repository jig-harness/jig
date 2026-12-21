import { expect, test } from "bun:test";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { openWork } from "./hub-work-fixture.ts";

test("new shares cannot grant requests already charged to the old owner window", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();
  const windowStartAtMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const owner = "github-reads.7";
  const request = {
    key: owner,
    destination: "https://api.github.com/graphql",
    windowStartAtMs,
    nowMs,
    limit: 12,
    block: 11,
    atLeast: 1,
  };
  expect(await hub.hub.grantOutbound(request)).toMatchObject({
    ok: true,
    answer: { kind: "granted", units: 11 },
  });
  const shares = {
    ...request,
    limit: 4,
    block: 4,
    parent: { key: owner, limit: 12 },
  };
  expect(
    await hub.hub.grantOutbound({ ...shares, key: `${owner}.repo.11` }),
  ).toMatchObject({ ok: true, answer: { kind: "granted", units: 1 } });
  expect(
    await hub.hub.grantOutbound({ ...shares, key: `${owner}.repo.12` }),
  ).toMatchObject({ ok: true, answer: { kind: "spent" } });
});

test("background shares of a changed configuration leave the reserve alone", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const nowMs = scratch.clock.now();
  const owner = "github-reads.7";
  const reserve = { key: `${owner}.reserve`, limit: 4 };
  const parent = { key: owner, limit: 20 };
  const grant = (key: string, limit: number, held = {}) =>
    hub.hub.grantOutbound({
      key,
      destination: "https://api.github.com/graphql",
      windowStartAtMs: Math.floor(nowMs / 3_600_000) * 3_600_000,
      nowMs,
      limit,
      block: limit,
      atLeast: 1,
      parent: { ...parent, ...held },
    });
  // One repository spent its share before a second one was configured.
  await grant(`${owner}.repo.11`, 15, { reserve });
  await grant(reserve.key, 1);
  expect(await grant(`${owner}.repo.12`, 8, { reserve })).toMatchObject({
    answer: { kind: "granted", units: 1 },
  });
  expect(await grant(`${owner}.repo.12`, 8, { reserve })).toMatchObject({
    answer: { kind: "spent" },
  });
  expect(await grant(reserve.key, reserve.limit)).toMatchObject({
    answer: { kind: "granted", units: 3 },
  });
});
