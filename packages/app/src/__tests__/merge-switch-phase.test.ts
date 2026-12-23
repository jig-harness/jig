// Scope: the Merge pane offers "Merge when ready" once the feed is live, even
// when the Hub's answer came while the page was still catching up.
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
