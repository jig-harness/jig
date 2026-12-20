import { expect, test } from "bun:test";
import type { WorkPublicationApprovedEvent } from "@jig/protocol/contract";
import { workDecisions } from "./decisions.ts";

const approval = (id: string, workId: string, attempt = 1) =>
  ({
    kind: "work.publication.approved",
    v: 1,
    id,
    payload: { workId, attempt },
  }) as WorkPublicationApprovedEvent;

test("each attempt keeps its own newest approval until it is over", () => {
  const decisions = workDecisions();
  const one = { workId: "issue:one", attempt: 1 };
  const two = { workId: "issue:two", attempt: 1 };
  decisions.approved(approval("a", one.workId));
  decisions.approved(approval("b", two.workId));
  decisions.approved(approval("c", two.workId));
  expect(decisions.of(one)?.id).toBe("a");
  expect(decisions.of(two)?.id).toBe("c");
  expect(decisions.of({ ...one, attempt: 2 })).toBeUndefined();
  decisions.over(two);
  expect(decisions.of(two)).toBeUndefined();
  expect(decisions.of(one)?.id).toBe("a");
});
