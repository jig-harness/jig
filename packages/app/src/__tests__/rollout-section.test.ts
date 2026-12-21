import { expect, test } from "bun:test";
import type { RolloutStatus } from "@jig/protocol/rolling-upgrade-viewer";
import { ViewerError } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { minute, setup } from "./health-case.ts";

useDocument();

const digest = (character: string) => `sha256:${character.repeat(64)}`;
const running: RolloutStatus = {
  generation: 4,
  state: "active",
  transitionId: "1.4-to-1.5",
  approval: {
    by: "operator-1",
    expiresAtMs: NOW + 180 * minute,
    maxUnavailable: 2,
  },
  overlapEndsAtMs: NOW + 48 * 60 * minute,
  revocationsCheckedAtMs: NOW - 7 * minute,
  hub: { digest: digest("a"), step: "writer" },
  handover: null,
  stoppedBecause: null,
  unavailable: 1,
  upgraded: 3,
  installations: [
    {
      hostId: "b".repeat(32),
      label: "Build host",
      platform: "linux-x64",
      state: "revoked",
      packages: { dispatcher: digest("c"), "plugin:codex": digest("d") },
      step: null,
      attempts: 5,
      lastContactAtMs: NOW - 9 * minute,
      nextAction: "Install a release that is not revoked",
    },
  ],
  nextAction: "Move the next host",
};

type View = ReturnType<typeof setup>;
const section = ({ fleet }: View) => {
  const found = fleet.root.querySelector<HTMLElement>(".rollout-section");
  if (!found) throw new Error("Missing section");
  return found;
};
const shown = (view: View) => until(() => !section(view).hidden);
/** The value beside each label, of the rollout itself or of its first host. */
const table = (root: ParentNode, list: string) =>
  Object.fromEntries(
    [...(root.querySelector(list)?.children ?? [])].map(({ children }) => [
      children[0]?.textContent,
      children[1]?.textContent,
    ]),
  );
const tags = (view: View) =>
  [...section(view).querySelectorAll(".tag")].map(
    ({ className, textContent }) => [className, textContent],
  );

function open(options: Parameters<typeof setup>[0]) {
  const view = setup(options);
  return Object.assign(view, { [Symbol.dispose]: () => view.fleet.dispose() });
}

test("Fleet Health shows a rolling upgrade with what each host runs", async () => {
  using view = open({ rollout: () => Promise.resolve(running) });
  await shown(view);
  expect(table(section(view), ".rollout > .health-facts")).toEqual({
    Next: "Move the next host",
    Hub: "writer · aaaaaaaaaaaa",
    "Hosts at the last step": "3 of 1",
    "Hosts out of work": "1, at most 2 at a time",
    Approved: "by operator-1, for another 3 h",
    "Mixed packages": "for another 2 d",
    "Revocations checked": "7 min ago",
  });
  expect(table(section(view), ".rollout-host .health-facts")).toEqual({
    Step: "None",
    Packages: "dispatcher cccccccccccc, plugin:codex dddddddddddd",
    "Open work": "5",
    "Last contact": "9 min ago",
    Next: "Install a release that is not revoked",
  });
  expect(tags(view)).toEqual([
    ["tag ready", "Active"],
    ["tag blocked", "Revoked"],
  ]);
});

test("a halted rollout says why, and an ended approval says that it ended", async () => {
  using view = open({
    rollout: () =>
      Promise.resolve({
        ...running,
        state: "halted",
        stoppedBecause: "A release was revoked",
        handover: "prepared",
        approval: {
          by: "operator-1",
          expiresAtMs: NOW,
          maxUnavailable: 2,
        },
      }),
  });
  await shown(view);
  expect(section(view).querySelector(".bad")?.textContent).toBe(
    "A release was revoked",
  );
  expect(tags(view)[0]).toEqual(["tag blocked", "Halted"]);
  expect(table(section(view), ".rollout > .health-facts")).toMatchObject({
    Approved: "by operator-1, expired",
    "Hub handover": "Prepared",
  });
});

test("a Hub that serves no status leaves the page as it was and is asked rarely", async () => {
  using view = open({});
  await view.settled();
  await until(() => view.rollout.mock.calls.length === 1);
  expect(section(view).hidden).toBe(true);
  expect(section(view).childElementCount).toBe(0);
  view.elapse(9 * minute);
  view.change({});
  expect(view.rollout).toHaveBeenCalledTimes(1);
  view.elapse(minute);
  view.change({});
  expect(view.rollout).toHaveBeenCalledTimes(2);
});

test("a viewer who may not read health asks for no status", async () => {
  using view = open({
    capabilities: ["work.read"],
    rollout: () => Promise.resolve(running),
  });
  await view.settled();
  expect(view.rollout).not.toHaveBeenCalled();
  expect(section(view).hidden).toBe(true);
});

test("a failed read keeps the last status and says so, and the next one is current", async () => {
  let failing = false;
  using view = open({
    rollout: () =>
      failing
        ? Promise.reject(new ViewerError("hub-busy"))
        : Promise.resolve(running),
  });
  await shown(view);
  const problem = () =>
    section(view).querySelector(".checking-text")?.textContent;
  expect(problem()).toBeUndefined();
  failing = true;
  view.elapse(minute / 2 - 1);
  view.change({});
  expect(view.rollout).toHaveBeenCalledTimes(1);
  view.elapse(1);
  view.change({});
  await until(() => !!problem());
  expect(problem()).toBe("Rollout status unavailable. (hub-busy)");
  expect(section(view).textContent).toContain("1.4-to-1.5");
  failing = false;
  view.elapse(minute / 2);
  view.change({});
  await until(() => !problem());
});

test("a page that is not live marks the status as old and reads it again at once", async () => {
  using view = open({ rollout: () => Promise.resolve(running) });
  await shown(view);
  view.change({ phase: "offline" });
  expect(section(view).textContent).toContain(
    "Not live. This is the last report.",
  );
  view.elapse(minute);
  view.change({});
  expect(view.rollout).toHaveBeenCalledTimes(1);
  view.change({ phase: "live" });
  expect(view.rollout).toHaveBeenCalledTimes(2);
});

test("another access drops the status, and an answer for the old one is not shown", async () => {
  const late = Promise.withResolvers<RolloutStatus>();
  const signals: AbortSignal[] = [];
  using view = open({
    rollout: (signal) => {
      signals.push(signal);
      return signals.length === 2
        ? late.promise
        : signals.length === 1
          ? Promise.resolve(running)
          : Promise.reject(new ViewerError("not-found"));
    },
  });
  await shown(view);
  view.elapse(minute);
  view.change({});
  view.change({ scopeEpoch: 1 });
  expect(section(view).hidden).toBe(true);
  expect(signals.map(({ aborted }) => aborted)).toEqual([false, true, false]);
  late.resolve(running);
  await late.promise;
  await Bun.sleep(0);
  expect(section(view).hidden).toBe(true);
});

test("one read runs at a time, waits as long as the Hub asked, and ends with the page", async () => {
  const signals: AbortSignal[] = [];
  using view = open({
    capacityFrom: NOW + minute,
    rollout: (signal) => {
      signals.push(signal);
      return new Promise(() => {});
    },
  });
  view.change({});
  expect(signals).toHaveLength(0);
  view.elapse(minute);
  view.change({});
  view.change({});
  expect(signals.map(({ aborted }) => aborted)).toEqual([false]);
  view.fleet.dispose();
  expect(signals.map(({ aborted }) => aborted)).toEqual([true]);
});

test("a read that a lost connection ended runs again once the page is live", async () => {
  const first = Promise.withResolvers<RolloutStatus>();
  let reads = 0;
  using view = open({
    rollout: () => (reads++ ? Promise.resolve(running) : first.promise),
  });
  view.change({ phase: "offline" });
  first.reject(new ViewerError("offline"));
  await Bun.sleep(0);
  view.change({ phase: "live" });
  expect(view.rollout).toHaveBeenCalledTimes(2);
  await shown(view);
  expect(section(view).querySelector(".checking-text")).toBeNull();
});
