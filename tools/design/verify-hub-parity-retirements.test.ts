import { afterEach, describe, expect, test } from "bun:test";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import { fixtures, REPO_ROOT } from "./hub-parity/test-helpers.ts";

const { copyParity, editWorkflows, editCase, cleanup } = fixtures();

afterEach(cleanup);

describe("hub parity retirements", () => {
  test("an entry without a case or a retirement fails", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => (w.id === "skill:review" ? { ...w, cases: [] } : w)),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:review: map it to cases or to a retirement, exactly one of the two",
    );
  });

  test("a retirement must name an existing design section", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch"
          ? {
              ...w,
              retirement: "design/hub-protocol/catalog.md#no-such-section",
            }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch: retirement design/hub-protocol/catalog.md#no-such-section names no design section",
    );
  });

  test("a retirement must name a row of the cutover retirements", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch probe"
          ? { ...w, retiredMechanism: "Something never retired" }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch probe: its retirement names no row of design/hub-protocol/catalog.md's cutover retirements",
    );
  });

  test("an overlap case must inherit a writer, a hold and an uncertain effect", () => {
    const dir = copyParity();
    editCase(dir, "overlap-takeover", (c) => {
      if (c.prior) c.prior.holds = [];
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case overlap-takeover: an overlap case needs a prior writer, an active hold and an uncertain effect",
    );
  });
});
