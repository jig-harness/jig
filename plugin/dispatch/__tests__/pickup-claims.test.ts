/**
 * dispatch: the hub claim on a pickup's work key. A repository the machine
 * file opts in asks for it before the pickup opens its workspace, and waits
 * while another host holds the item; a repository one host dispatches asks
 * nothing at all.
 */
import { describe, expect, it } from "bun:test";
import { failed, ok } from "../../shared/outcome.ts";
import type {
  LaunchDraft,
  SharedRecords,
  SharedTarget,
} from "../../shared/records/shared.ts";
import { pickupClaimer } from "../lib/pickup-claims.ts";
import type { SharedContext } from "../lib/shared-launches.ts";

function context(answer: Awaited<ReturnType<SharedRecords["claim"]>>) {
  const claims: { target: SharedTarget; draft: LaunchDraft }[] = [];
  const records = {
    medium: "hub",
    claim: async (target: SharedTarget, draft: LaunchDraft) => {
      claims.push({ target, draft });
      return answer;
    },
  } as unknown as SharedRecords;
  const shared: SharedContext = {
    records,
    slug: "Acme/Web",
    host: "sha256:aaaaaaaaaaaaaaaa",
    owner: true,
    login: "bot",
  };
  return { shared, claims };
}

describe("a pickup's hub claim", () => {
  it("is not asked for a repository the machine file does not opt in", () => {
    const { shared } = context(ok({ kind: "holds", id: 0, attempt: 1 }));
    expect(
      pickupClaimer(shared, { sharedRecords: "hub", pickupClaims: [] }),
    ).toBeUndefined();
    expect(
      pickupClaimer(shared, {
        sharedRecords: "forge",
        pickupClaims: ["acme/web"],
      }),
    ).toBeUndefined();
  });

  it("claims the item's work key for its launch record, and lets the pickup open when it holds", async () => {
    const { shared, claims } = context(
      ok({ kind: "holds", id: 0, attempt: 1 }),
    );
    const claim = pickupClaimer(shared, {
      sharedRecords: "hub",
      pickupClaims: ["acme/web"],
    });
    expect(
      (await claim?.(["ENG-42"], "20261214T000000Z-aaaaaaaa"))?.wait,
    ).toBeNull();
    expect(claims[0]?.target).toEqual({ repo: "Acme/Web", item: "ENG-42" });
    expect(claims[0]?.draft).toMatchObject({
      stage: "pickup",
      item: "ENG-42",
      action: "pickup",
      record: "20261214T000000Z-aaaaaaaa",
    });
  });

  it("waits while another host holds the item, or when the claim could not be made", async () => {
    const held = context(
      ok({
        kind: "held",
        by: {
          id: 0,
          stage: "pickup",
          login: "",
          createdAt: "",
          trusted: true,
          says: ok({
            pr: null,
            item: "ENG-42",
            attempt: 1,
            at: "",
            run: "tick",
            action: "pickup",
            record: null,
            host: "other-host",
            owner: null,
            facts: null,
            change: null,
            conflictStop: false,
            end: null,
            legacy: false,
          }),
        },
      }),
    );
    const opted = { sharedRecords: "hub" as const, pickupClaims: ["acme/web"] };
    const waiting = await pickupClaimer(held.shared, opted)?.(["ENG-42"], "r");
    expect(waiting?.wait).toBe("host other-host holds item ENG-42's pickup");
    const refused = context(failed("not-posted", "slots-full"));
    expect(
      (await pickupClaimer(refused.shared, opted)?.(["ENG-42"], "r"))?.wait,
    ).toBe("item ENG-42: the item's pickup could not be claimed: slots-full");
  });
});
