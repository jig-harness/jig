import { describe, expect, test } from "bun:test";
import {
  CLAIM_CALL_MS,
  type HubCallBudget,
  hubClaims,
  RENEW_BATCH,
} from "../claim-session.ts";
import { fakeHub } from "./fake-claims.ts";

const drive = { repository: "acme/web", stage: "drive", pr: 7 } as const;

function budget(ms = 10_000): HubCallBudget & { spent: () => number } {
  let spent = 0;
  return {
    left: () => ms - spent,
    spend: (n) => {
      spent += n;
    },
    spent: () => spent,
  };
}

describe("the hub claim session", () => {
  test("a grant names its attempt, and another host's claim answers held by it", async () => {
    const hub = fakeHub();
    hub.rows.set("acme/web drive 8", {
      host: "other-host",
      attempt: 3,
      ended: false,
    });
    const claims = hubClaims(hub.send, budget());
    expect(await claims.grant(drive, {})).toEqual({
      kind: "granted",
      attempt: 1,
    });
    expect(await claims.grant({ ...drive, pr: 8 }, {})).toEqual({
      kind: "held",
      host: "other-host",
      attempt: 3,
    });
    expect(claims.reachable()).toBe(true);
  });

  test("a slot-cap refusal is an answer, and the hub stays reachable", async () => {
    const hub = fakeHub();
    hub.mode = "slots-full";
    const claims = hubClaims(hub.send, budget());
    const grant = await claims.grant(drive, {});
    expect(grant.kind).toBe("refused");
    expect(grant.kind === "refused" && grant.code).toBe("slots-full");
    expect(claims.reachable()).toBe(true);
  });

  test("the quarantine marks the hub unreachable for the rest of the session", async () => {
    const hub = fakeHub();
    hub.mode = "quarantine";
    const codes: string[] = [];
    const claims = hubClaims(hub.send, budget(), (code) => codes.push(code));
    expect((await claims.grant(drive, {})).kind).toBe("unreachable");
    expect(claims.reachable()).toBe(false);
    expect(codes).toEqual(["quarantine"]);
  });

  test("the first failed call costs one deadline: later calls send nothing", async () => {
    const hub = fakeHub();
    hub.mode = "late";
    const spent = budget();
    const claims = hubClaims(hub.send, spent);
    expect((await claims.grant(drive, {})).kind).toBe("unreachable");
    expect(hub.timeouts).toEqual([CLAIM_CALL_MS]);
    expect((await claims.check({ ...drive, attempt: 1 })).kind).toBe(
      "unreachable",
    );
    expect((await claims.end({ ...drive, attempt: 1 }, {})).kind).toBe(
      "unreachable",
    );
    expect(await claims.renew([{ ...drive, attempt: 1 }])).toEqual({
      results: [],
      unreachable: expect.any(String),
    });
    expect(hub.calls).toHaveLength(1);
    expect(spent.spent()).toBeGreaterThanOrEqual(CLAIM_CALL_MS);
  });

  test("a call never outlasts what is left of the tick's budget, and a spent budget sends nothing", async () => {
    const hub = fakeHub();
    let left = 700;
    const claims = hubClaims(hub.send, {
      left: () => left,
      spend: () => undefined,
    });
    await claims.grant(drive, {});
    expect(hub.timeouts).toEqual([700]);
    left = 0;
    const grant = await claims.grant({ ...drive, pr: 9 }, {});
    expect(grant.kind).toBe("unreachable");
    expect(hub.calls).toHaveLength(1);
  });

  test("a renewal sends one call per batch and reads each lease's outcome", async () => {
    const hub = fakeHub();
    const claims = hubClaims(hub.send, budget());
    await claims.grant(drive, {});
    const leases = Array.from({ length: RENEW_BATCH + 1 }, (_, n) => ({
      ...drive,
      pr: n === 0 ? 7 : 1000 + n,
      attempt: 1,
    }));
    const answer = await claims.renew(leases);
    expect(hub.calls.filter((c) => c.startsWith("renew"))).toEqual([
      `renew ${RENEW_BATCH}`,
      "renew 1",
    ]);
    expect(answer.results[0]).toBe("renewed");
    expect(answer.results[1]).toBe("lost");
    expect(answer.unreachable).toBeUndefined();
  });

  test("a check reads held or lost, and an end of a claim not held is an answer", async () => {
    const hub = fakeHub();
    const claims = hubClaims(hub.send, budget());
    await claims.grant(drive, {});
    expect(await claims.check({ ...drive, attempt: 1 })).toEqual({
      kind: "held",
    });
    expect(await claims.check({ ...drive, attempt: 2 })).toEqual({
      kind: "lost",
      code: "superseded",
    });
    expect(await claims.end({ ...drive, attempt: 1 }, {})).toEqual({
      kind: "ended",
    });
    expect(await claims.end({ ...drive, attempt: 1 }, {})).toEqual({
      kind: "not-held",
    });
    expect(claims.reachable()).toBe(true);
  });
});
