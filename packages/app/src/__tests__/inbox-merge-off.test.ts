// Scope: what the card of a ready pull request says once the Hub's answer
// brings no Merge button: the reason, and GitHub where merging through Jig is
// off for the repository.
import { expect, test } from "bun:test";
import type { MergeControl } from "@jig/protocol/contract";
import type { LiveState } from "../live-viewer.ts";
import { until, useDocument } from "./dom.ts";
import { hello } from "./fixtures.ts";
import { inbox, mergeable, pull, ready } from "./inbox-fixture.ts";
import { withStorage } from "./storage.ts";

useDocument();

const PULL_URL = "https://github.com/acme/widgets/pull/7";
const MERGES = ["work.read", "work.merge"];
const PROMISE =
  "If this commit can be merged now, a Merge button stands below.";
const WITHHELD =
  "There is no Merge button for this commit now. What stands below says why.";
const OFF = "Merging through Jig is off for this repository.";

/** The open card of a ready pull request, once the Hub's answer stands. */
async function answered(control: Partial<MergeControl>) {
  const shown = await inbox(MERGES, ready, { ...pull, url: PULL_URL }, [
    mergeable(control),
  ]);
  const { detail } = shown.view;
  await until(
    () => detail.querySelector('[data-merge-status="answered"]') !== null,
  );
  return {
    ...shown,
    text: () => detail.textContent ?? "",
    standing: () => detail.querySelector(".merge-standing"),
    guidance: () => detail.querySelector(".inbox-guidance")?.textContent,
  };
}

test("a ready card says that merging through Jig is off and links to GitHub", () =>
  withStorage(async () => {
    const { view, text, standing, guidance } = await answered({
      button: "none",
      unavailable: "no-merge-identity",
    });
    expect(text()).not.toContain(PROMISE);
    expect(guidance()).toBe(WITHHELD);
    expect(standing()?.querySelector("strong")?.textContent).toBe(
      "Merge on GitHub",
    );
    expect(text().split(OFF)).toHaveLength(2);
    expect(text()).not.toContain("Merge “");
    expect(standing()?.querySelector("a")?.getAttribute("href")).toBe(PULL_URL);
    expect(standing()?.querySelector("button")).toBeNull();
    view.dispose();
  }));

test("a ready card keeps its words and its button where merging is on", () =>
  withStorage(async () => {
    const { view, standing, guidance } = await answered({});
    expect(guidance()).toStartWith(PROMISE);
    expect(
      view.root.querySelector(".inbox-row .record-title")?.textContent,
    ).toBe("Merge “Export report”?");
    expect(standing()?.querySelector("button")?.textContent).toBe("Merge");
    view.dispose();
  }));

test.each([
  [
    "the person's grant",
    { button: "none", unavailable: "not-permitted" },
    "Merging needs permission.",
  ],
  [
    "a hold",
    { button: "none", unavailable: "held" },
    "A person must lift the hold",
  ],
  [
    "a check that runs again",
    { button: "none", waitsFor: ["checks"] },
    "Waiting for checks to finish.",
  ],
  [
    "a newer commit",
    { occurrenceId: "merge-ready:later" },
    "This pull request has a newer commit or newer evidence than this card.",
  ],
] as const)(
  "a ready card without a button names %s, not the switch",
  (_why, control, reason) =>
    withStorage(async () => {
      const { view, text, guidance } = await answered(
        control as Partial<MergeControl>,
      );
      expect(guidance()).toBe(WITHHELD);
      expect(text()).toContain(reason);
      expect(text()).toContain("“Export report” can’t be merged here now");
      expect(text()).not.toContain("Merge “");
      expect(text()).not.toContain("Its checks and review");
      expect(text()).not.toContain(OFF);
      view.dispose();
    }),
);

test("a card opened after one without a button makes its own promise again", () =>
  withStorage(async () => {
    const { view, set, merges, guidance } = await answered({
      button: "none",
      unavailable: "no-merge-identity",
    });
    expect(guidance()).toBe(WITHHELD);
    merges.splice(0, 1, mergeable());
    set([
      { ...ready, inboxId: "merge-ready:y", occurrenceId: "merge-ready:y" },
    ]);
    expect(guidance()).toStartWith(PROMISE);
    view.dispose();
  }));

test("a ready card without fresh facts asks nothing, says when they were read and links to GitHub", () =>
  withStorage(async () => {
    const { view, set, merges, text, standing } = await answered({
      button: "none",
      waitsFor: ["evidence"],
      unread: ["mergeability"],
    });
    const heading = () => view.detail.querySelector("h2")?.textContent;
    expect(heading()).toBe("“Export report” waits for fresh facts from GitHub");
    expect(text()).toContain("Jig last read it in full");
    expect(text()).toContain("so there is no Merge button now");
    for (const claim of [PROMISE, "Its checks and review", "Merge “", OFF])
      expect(text()).not.toContain(claim);
    expect(standing()?.querySelector("a")?.getAttribute("href")).toBe(PULL_URL);
    expect(standing()?.querySelector("button")).toBeNull();

    // The facts came: the card asks its question again.
    merges.splice(0, 1, mergeable());
    set([ready], { ...pull, url: PULL_URL }, { dataVersion: 99 });
    await until(() => standing()?.querySelector("button") !== null);
    expect(heading()).toBe("Merge “Export report”?");
    expect(text()).toContain(PROMISE);
    view.dispose();
  }));

test("missing facts keep the GitHub link beside the switch and promise no button", () =>
  withStorage(async () => {
    const { view, text, standing } = await answered({
      button: "none",
      whenReady: "off",
      waitsFor: ["evidence", "checks"],
    });
    expect(standing()?.querySelector('[role="switch"]')).not.toBeNull();
    expect(standing()?.querySelector("a")?.getAttribute("href")).toBe(PULL_URL);
    expect(text()).not.toContain("The button comes");
    view.dispose();
  }));

test("a card whose merge is under way keeps its question", () =>
  withStorage(async () => {
    const { view, text } = await answered({
      button: "none",
      wish: {
        stage: "waiting",
        requestId: "wish-1",
        mode: "merge",
        askedBy: "kit",
        askedAtMs: 1,
        endsAtMs: 2,
        headSha: "a".repeat(40),
      },
    });
    expect(text()).toContain("Merge “Export report”?");
    expect(text()).toContain("Cancel merge");
    view.dispose();
  }));

/** May not merge, and is the reviewer `octo`. */
const REVIEWS = {
  authority: {
    ...hello,
    capabilities: ["work.read"],
    repositories: [pull.repoId],
    workIdentities: [{ source: "github.com", id: "octo" }],
  },
} satisfies Partial<LiveState>;

test("a person who may not merge is asked nothing, in the list or on the card", () =>
  withStorage(async () => {
    const { view, set } = await inbox(["work.read"], ready, {
      ...pull,
      url: PULL_URL,
    });
    // It waits for others until a review is asked of this person.
    expect(view.root.querySelector(".inbox-row")).toBeNull();
    set([ready], { ...pull, requestedReviewers: ["octo"] }, REVIEWS);
    const line = view.root.querySelector(".inbox-row .record-title");
    expect(line?.textContent).toBe("“Export report” can’t be merged here now");
    expect(view.detail.querySelector("h2")?.textContent).toBe(
      "“Export report” can’t be merged here now",
    );
    expect(view.detail.querySelector(".inbox-guidance")?.textContent).toBe(
      "Your access does not allow this here. Someone who may act on this repository has to.",
    );
    expect(view.detail.textContent).not.toContain("Merge “");
    view.dispose();
  }));
