import { expect, test } from "bun:test";
import type {
  HostCapacityEntry,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { h } from "../dom.ts";
import { Frame } from "../frame.ts";
import { isSilent } from "../health-model.ts";
import { useDocument } from "./dom.ts";
import { NOW, ready } from "./fixtures.ts";
import { minute, setup, shared } from "./health-case.ts";

useDocument();

const silent: HostCapacityEntry = {
  ...shared,
  status: "offline",
  lastSeenAtMs: NOW - 40 * minute,
};
const row = (workId: string, edit: Partial<ViewerRowUpdate>) => ({
  ...ready,
  workId,
  title: `Item ${workId}`,
  state: "running" as const,
  ...edit,
});

test("a silent host's card says since when and which waiting results it holds", async () => {
  const view = setup({ fleetScope: "all", health: { hosts: [silent] } });
  try {
    await view.settled();
    const before = view.state().view;
    if (!before) throw new Error("Missing test view");
    view.change({
      view: {
        ...before,
        rows: new Map(
          [
            row("held", {
              hostId: silent.hostId,
              approvalAskedAtMs: NOW - 50 * minute,
            }),
            row("running", { hostId: silent.hostId }),
            row("elsewhere", {
              hostId: "e".repeat(32),
              approvalAskedAtMs: NOW - minute,
            }),
          ].map((each) => [each.workId, each]),
        ),
      },
    });
    const card = view.fleet.root.querySelector(".host-card");
    const text = card?.textContent ?? "";
    expect(text).toContain("Silent");
    expect(text).toContain("No report since");
    expect(text).toContain("(40m ago)");
    expect(text).toContain(
      "Item held can't be published until the machine is back",
    );
    expect(text).not.toContain("Item running");
    expect(text).not.toContain("Item elsewhere");
    expect(card?.querySelector<HTMLAnchorElement>(".health-list a")?.hash).toBe(
      "#work/held",
    );
  } finally {
    view.fleet.dispose?.();
  }
});

test("a silent host that holds nothing says so, and a host that calls has no such section", async () => {
  const view = setup({
    fleetScope: "all",
    health: { hosts: [silent, { ...shared, hostId: "f".repeat(32) }] },
  });
  try {
    await view.settled();
    const [quiet, calling] = view.fleet.root.querySelectorAll(".host-card");
    expect(quiet?.textContent).toContain(
      "No result you can see waits for approval on it",
    );
    expect(calling?.textContent).not.toContain("No report since");
  } finally {
    view.fleet.dispose?.();
  }
});

test.each([
  ["silent after it called", silent, true],
  ["calling", shared, false],
  ["paused, which still calls", { ...shared, status: "draining" }, false],
  ["removed on purpose", { ...silent, status: "revoked" }, false],
  ["never heard from", { ...silent, lastSeenAtMs: 0 }, false],
] as const)("a host %s is silent: %p", (_, host, expected) => {
  expect(isSilent(host as HostCapacityEntry)).toBe(expected);
});

test("Health carries one sign while a host is silent, and none when it is back", () => {
  const frame = new Frame(h("label"), "Ctrl K");
  const at = {
    section: "work",
    workId: undefined,
    connection: { text: "Live", mark: "live" },
    listed: false,
    ready: 0,
    decisions: 0,
  } as const;
  const sign = () =>
    frame.root.querySelector<HTMLElement>("nav a[href='#health'] .count");
  frame.update(at);
  expect(sign()?.hidden).toBe(true);
  frame.update({ ...at, hostSilent: true });
  expect(sign()?.hidden).toBe(false);
  expect(sign()?.textContent).toBe("! A machine is silent");
  frame.update({ ...at, hostSilent: true, capacityWaiting: true });
  expect(sign()?.textContent).toBe(
    "! A machine is silent. Work waits for account capacity",
  );
  frame.update(at);
  expect(sign()?.hidden).toBe(true);
  expect(sign()?.textContent).toBe("");
});

test("the bar reads out a wait and its end, not every short return", () => {
  const frame = new Frame(h("label"), "Ctrl K");
  const bar = frame.root.querySelector(".connection");
  const say = (mark: "live" | "quiet" | "offline", text: string) => {
    frame.update({
      section: "work",
      workId: undefined,
      connection: { text, mark },
      listed: false,
      ready: 0,
      decisions: 0,
    });
    expect(bar?.textContent).toBe(text);
    return bar?.getAttribute("aria-live");
  };
  expect(say("quiet", "as of 04:31")).toBe("off");
  expect(say("live", "Live")).toBe("off");
  expect(say("offline", "Offline · as of 04:31")).toBe("polite");
  expect(say("quiet", "as of 04:31")).toBe("off");
  expect(say("live", "Live")).toBe("polite");
});
