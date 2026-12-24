// Scope: the Merge pane says who acts next on a waiting pull request: a
// person, with the act that settles it, or nobody, because it settles by
// itself.
import { expect, test } from "bun:test";
import type { MergeControl } from "@jig/protocol/contract";
import { MergeActions } from "../merge-actions.ts";
import { nextActor } from "../merge-words.ts";
import type { OpenWorkActions } from "../open-work-actions.ts";
import { until, useDocument } from "./dom.ts";
import { hello } from "./fixtures.ts";
import { withStorage } from "./storage.ts";
import { mergeable, pull } from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

function waiting(more: Partial<MergeControl>): MergeControl {
  return {
    workId: "pull:github.com:1001:9",
    repoId: "sample/widgets",
    prNumber: 9,
    evidenceRevision: 3,
    button: "none",
    whenReady: "off",
    waitsFor: [],
    ...more,
  } as MergeControl;
}

const wish = (
  stage: NonNullable<MergeControl["wish"]>["stage"],
  more: Partial<NonNullable<MergeControl["wish"]>> = {},
): NonNullable<MergeControl["wish"]> => ({
  requestId: "request-9",
  mode: "when-ready",
  stage,
  askedBy: "octo",
  askedAtMs: 1,
  endsAtMs: 2,
  headSha: "a".repeat(40),
  ...more,
});

test("a wait only a person settles names the person's act", () => {
  expect(nextActor(waiting({ waitsFor: ["approval"] }))).toBe(
    "A person acts next: approve it.",
  );
  expect(nextActor(waiting({ waitsFor: ["draft"] }))).toBe(
    "A person acts next: mark it ready.",
  );
  expect(nextActor(waiting({ waitsFor: ["behind-base"] }))).toBe(
    "A person acts next: update the branch.",
  );
  expect(nextActor(waiting({ waitsFor: ["human-gate"] }))).toBe(
    "A person acts next: make the decision.",
  );
});

test("several acts are named in the order of the waits, each once", () => {
  expect(
    nextActor(
      waiting({ waitsFor: ["checks", "check-failed", "threads", "approval"] }),
    ),
  ).toBe(
    "A person acts next: re-run the failed check or re-arm the drive, answer the review threads and approve it.",
  );
  expect(nextActor(waiting({ waitsFor: ["hold", "stop"] }))).toBe(
    "A person acts next: lift the hold and lift the stop.",
  );
});

test("a wait that settles by itself says nobody needs to act", () => {
  expect(nextActor(waiting({ waitsFor: ["checks"] }))).toBe(
    "Nobody needs to act: this settles by itself.",
  );
  expect(
    nextActor(
      waiting({ waitsFor: ["evidence", "review", "jig-working", "host"] }),
    ),
  ).toBe("Nobody needs to act: this settles by itself.");
});

test("while the agent works, a failed check, a thread or a conflict is its own", () => {
  expect(
    nextActor(
      waiting({
        waitsFor: ["jig-working", "check-failed", "threads", "conflict"],
      }),
    ),
  ).toBe("Nobody needs to act: this settles by itself.");
  expect(
    nextActor(
      waiting({ waitsFor: ["jig-working", "check-failed", "approval"] }),
    ),
  ).toBe("A person acts next: approve it.");
});

test("a branch rule Jig cannot list waits on a person", () => {
  expect(
    nextActor(waiting({ waitsFor: ["evidence"], unread: ["branch-rules"] })),
  ).toBe("A person acts next: open the pull request on GitHub.");
  expect(
    nextActor(waiting({ waitsFor: ["evidence"], unread: ["checks"] })),
  ).toBe("Nobody needs to act: this settles by itself.");
});

test("an offer of an agent's check waits on a person to press it", () => {
  expect(
    nextActor(
      waiting({ button: "check-and-merge", waitsFor: ["merge-check"] }),
    ),
  ).toBe("A person acts next: press Check and merge.");
  expect(
    nextActor(
      waiting({
        button: "check-and-merge",
        waitsFor: ["merge-check"],
        wish: wish("waiting", { mode: "check-and-merge" }),
      }),
    ),
  ).toBe("Nobody needs to act: this settles by itself.");
});

test("the branch rule's act keeps the place of its wait", () => {
  expect(
    nextActor(
      waiting({ waitsFor: ["evidence", "approval"], unread: ["branch-rules"] }),
    ),
  ).toBe("A person acts next: open the pull request on GitHub and approve it.");
});

test("a conflict nobody drives waits on a person", () => {
  expect(nextActor(waiting({ waitsFor: ["conflict"] }))).toBe(
    "A person acts next: fix the conflict.",
  );
});

test("a wait on another pull request names nobody", () => {
  expect(nextActor(waiting({ waitsFor: ["dependency"] }))).toBeUndefined();
  expect(
    nextActor(waiting({ waitsFor: ["checks", "dependency"] })),
  ).toBeUndefined();
  expect(nextActor(waiting({ waitsFor: ["dependency", "approval"] }))).toBe(
    "A person acts next: approve it.",
  );
});

test("only a waiting pull request says who acts next", () => {
  expect(nextActor(waiting({ button: "merge" }))).toBeUndefined();
  expect(nextActor(waiting({ waitsFor: [] }))).toBeUndefined();
  expect(
    nextActor(waiting({ waitsFor: ["hold"], unavailable: "held" })),
  ).toBeUndefined();
  expect(
    nextActor(waiting({ waitsFor: ["approval"], wish: wish("checking") })),
  ).toBeUndefined();
  expect(
    nextActor(
      waiting({
        waitsFor: ["approval"],
        wish: wish("ended", { endReason: "check-failed" }),
      }),
    ),
  ).toBeUndefined();
  expect(
    nextActor(waiting({ waitsFor: ["approval"], wish: wish("waiting") })),
  ).toBe("A person acts next: approve it.");
});

test("a wait code this page does not know names nobody", () => {
  expect(
    nextActor(waiting({ waitsFor: ["checks", "later-code" as never] })),
  ).toBeUndefined();
  expect(
    nextActor(waiting({ waitsFor: ["approval", "later-code" as never] })),
  ).toBeUndefined();
});

test("the pane shows who acts next under its wait sentence", () =>
  withStorage(async () => {
    const fixture = await writesFixture();
    const control = mergeable({
      button: "none",
      whenReady: "off",
      waitsFor: ["approval"],
    });
    Object.defineProperties(fixture.viewer, {
      merge: {
        value: async () => ({ items: [control], truncated: false }),
      },
      openWork: {
        value: {
          confirmed: () => true,
          allows: () => false,
        } as unknown as OpenWorkActions,
      },
    });
    const actions = new MergeActions(fixture.viewer);
    const next = () =>
      actions.root.querySelector<HTMLElement>("[data-merge-next]")?.textContent;
    actions.update(
      fixture.set({
        authority: {
          ...hello,
          capabilities: ["work.read", "work.merge"],
        } as never,
        phase: "live",
        parallelWork: true,
        current: true,
      }),
      { workId: pull.workId, repoId: pull.repoId, prNumber: 7 },
    );
    await until(() => !!next(), 2_000).catch(() => undefined);
    expect(next()).toBe("A person acts next: approve it.");
    expect(actions.root.textContent).toContain("Waiting for approval.");
    actions.dispose();
  }));
