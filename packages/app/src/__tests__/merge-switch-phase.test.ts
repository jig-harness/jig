// Scope: the Merge pane offers "Merge when ready" once the feed is live, even
// when the Hub's answer came while the page was still catching up, and records
// whether its heading shows that answer.
import { expect, test } from "bun:test";
import { MergeActions } from "../merge-actions.ts";
import type { OpenWorkActions } from "../open-work-actions.ts";
import { until, useDocument } from "./dom.ts";
import { hello } from "./fixtures.ts";
import { mergeable, pull } from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const MERGE = ["work.read", "work.merge"];

const switches = (root: HTMLElement) =>
  [...root.querySelectorAll('[role="switch"]')].map((node) => node.textContent);

test("an answer read while catching up shows the switch once the feed is live", async () => {
  const fixture = await writesFixture();
  let reads = 0;
  // Behind its base: no Merge button, only the standing wish.
  const control = mergeable({ button: "none", whenReady: "off" });
  Object.defineProperties(fixture.viewer, {
    merge: {
      value: async () => {
        reads += 1;
        return { items: [control], truncated: false };
      },
    },
    // The page has confirmed this work before its full snapshot.
    openWork: {
      value: {
        confirmed: () => true,
        allows: () => false,
      } as unknown as OpenWorkActions,
    },
  });
  const actions = new MergeActions(fixture.viewer);
  const target = { workId: pull.workId, repoId: pull.repoId, prNumber: 7 };
  actions.update(
    fixture.set({
      authority: { ...hello, capabilities: MERGE } as never,
      phase: "catching-up",
      parallelWork: true,
      current: false,
    }),
    target,
  );
  await until(() => reads > 0 && !!actions.root.textContent);
  await Bun.sleep(0);
  expect(switches(actions.root)).toEqual([]);

  const before = reads;
  actions.update(fixture.set({ phase: "live", current: true }), target);
  await until(() => reads > before);
  await until(() => switches(actions.root).length > 0, 2_000).catch(
    () => undefined,
  );
  expect(switches(actions.root)).toEqual(["Merge when ready"]);
  actions.dispose();
});

test("the pane records whether its heading shows the Hub's answer", async () => {
  const fixture = await writesFixture();
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  const control = mergeable({ button: "none", whenReady: "off" });
  Object.defineProperty(fixture.viewer, "merge", {
    value: async () => {
      await answered;
      return { items: [control], truncated: false };
    },
  });
  const actions = new MergeActions(fixture.viewer);
  const recorded = () =>
    actions.root.querySelector<HTMLElement>("[data-merge-status]")?.dataset
      .mergeStatus;
  actions.update(
    fixture.set({
      authority: { ...hello, capabilities: MERGE } as never,
      phase: "live",
      current: true,
    }),
    { workId: pull.workId, repoId: pull.repoId, prNumber: 7 },
  );
  expect(recorded()).toBe("checking");
  answer();
  await until(() => recorded() !== "checking", 2_000).catch(() => undefined);
  expect(recorded()).toBe("answered");
  // The forge's silence comes from the work row, not from the Merge read.
  actions.update(fixture.set({}), {
    workId: pull.workId,
    repoId: pull.repoId,
    prNumber: 7,
    unanswered: "GitHub did not answer.",
  });
  expect(recorded()).toBe("unanswered");
  actions.dispose();
});
