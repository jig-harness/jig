import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { PublicationReview } from "../publication-review.ts";
import { until, useDocument } from "./dom.ts";

useDocument();

const live = {
  phase: "live",
  scopeEpoch: 1,
  authority: {
    principalKind: "human",
    capabilities: ["work.read", "work.operate"],
  },
} as unknown as LiveState;

async function reviewOf(
  protectedFiles: string[],
  canApprove = true,
  section: "work" | "inbox" = "work",
) {
  const content = {
    commit: "a".repeat(40),
    title: "Say two",
    body: "It says <b>two</b> now.",
    files: ["README.md", ".config/jig.yaml", "x\u202e.ts"],
    protectedFiles,
    diff: "+<b>two</b>\n+hidden\u202e",
  };
  const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;
  const sent: unknown[] = [];
  const view = new PublicationReview({
    publication: async () => ({
      preview: { ...content, digest },
      attempt: 1,
      canApprove,
      canWithdraw: false,
    }),
    change: async (_kind: string, intent: unknown) => {
      sent.push(intent);
    },
  } as unknown as LiveViewer);
  view.update(live, { section }, "issue:github.com:12345:7");
  await until(() => view.root.querySelector(".publication-result") !== null);
  return { view, sent, digest };
}

test("a waiting result shows its protected paths and one Publish button", async () => {
  const { view, sent, digest } = await reviewOf([
    ".config/jig.yaml",
    "x\u202e.ts",
  ]);
  expect(
    [...view.root.querySelectorAll("li")].map((item) => item.textContent),
  ).toEqual([".config/jig.yaml", "x‹U+202E›.ts"]);
  // The pull request is where the change is read: no text, no diff.
  expect(view.root.textContent).not.toContain("Say two");
  expect(view.root.querySelector("pre, b, details")).toBeNull();
  const buttons = [...view.root.querySelectorAll("button")];
  expect(buttons.map((one) => one.textContent)).toEqual([
    "Publish result that changes protected paths",
  ]);
  buttons[0]?.click();
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    expect.objectContaining({
      action: "approve",
      attempt: 1,
      digest,
      protectedFilesRead: true,
    }),
  ]);
  view.dispose();
});

test("a page honors an older Hub that withholds approval", async () => {
  const { view } = await reviewOf(["README.md"], false);
  expect(view.root.querySelector("button")).toBeNull();
  expect(view.root.textContent).not.toContain("Use a computer");
  view.dispose();
});

test("an item passed on the way to another is not asked for", async () => {
  const asked: string[] = [];
  const view = new PublicationReview({
    publication: async (id: string) => {
      asked.push(id);
      return { canApprove: false, canWithdraw: false };
    },
  } as unknown as LiveViewer);
  for (const id of ["first", "second", "third"])
    view.update(live, { section: "work" }, id);
  await until(() => asked.length > 0);
  expect(asked).toEqual(["third"]);
  view.dispose();
});

test("a recorded Publish does not send the person to a computer", async () => {
  const content = {
    commit: "a".repeat(40),
    title: "Say two",
    body: "",
    files: ["README.md"],
    protectedFiles: ["README.md"],
  };
  const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;
  const view = new PublicationReview({
    publication: async () => ({
      preview: { ...content, digest },
      attempt: 1,
      canApprove: false,
      canWithdraw: true,
    }),
  } as unknown as LiveViewer);
  view.update(live, { section: "work" }, "issue:github.com:12345:7");
  await until(() => view.root.querySelector(".publication-result") !== null);
  expect(view.root.textContent).not.toContain("Use a computer");
  expect(view.root.querySelector("button")).toBeNull();
  view.dispose();
});

test("a moved round does not send the person to a computer", async () => {
  const content = {
    commit: "a".repeat(40),
    title: "Repair the failed checks of #41 (round 1)",
    body: "",
    files: [".config/jig.yaml"],
    protectedFiles: [".config/jig.yaml"],
  };
  const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;
  const view = new PublicationReview({
    publication: async () => ({
      preview: { ...content, digest },
      attempt: 1,
      canApprove: false,
      canWithdraw: false,
      roundMoved: true,
    }),
  } as unknown as LiveViewer);
  view.update(live, { section: "work" }, "pull:github.com:12345:41");
  await until(() => view.root.querySelector(".publication-result") !== null);
  expect(view.root.textContent).toContain("can no longer publish");
  expect(view.root.textContent).not.toContain("Use a computer");
  expect(view.root.querySelector("button")).toBeNull();
  view.dispose();
});

test("the Inbox names every changed file and says when none is protected", async () => {
  const files = ["README.md", "docs/guide.md"];
  const shown = async (protectedFiles: string[]) => {
    const content = {
      commit: "a".repeat(40),
      title: "Say two",
      body: "",
      files,
      protectedFiles,
      diff: "+two",
    };
    const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;
    const view = new PublicationReview({
      publication: async () => ({
        preview: { ...content, digest },
        attempt: 1,
        canApprove: true,
        canWithdraw: false,
      }),
    } as unknown as LiveViewer);
    view.update(live, { section: "inbox" }, "issue:github.com:12345:7");
    expect(view.root.textContent).toBe("Reading the prepared change…");
    await until(() => view.root.querySelector("button") !== null);
    const text = view.root.textContent ?? "";
    view.dispose();
    return text;
  };
  const open = await shown([]);
  expect(open).toContain("2 changed files");
  for (const file of files) expect(open).toContain(file);
  expect(open).toContain("None of the changed files is protected.");
  const guarded = await shown(["README.md"]);
  expect(guarded).toContain("This result changes protected paths:README.md");
  expect(guarded).not.toContain("None of the changed files");
});

test("the Inbox says when the prepared change cannot be read", async () => {
  const view = new PublicationReview({
    publication: async () => {
      throw new Error("offline");
    },
  } as unknown as LiveViewer);
  view.update(live, { section: "inbox" }, "issue:github.com:12345:7");
  await until(() => view.root.textContent?.includes("cannot be read"));
  expect(view.root.querySelector("button")).toBeNull();
  view.dispose();
});

test("Inbox displays patch text with explicit direction controls", async () => {
  const { view } = await reviewOf([], true, "inbox");
  expect(view.root.querySelector("pre")?.textContent).toBe(
    "+<b>two</b>\n+hidden‹U+202E›",
  );
  expect(view.root.querySelector("pre b")).toBeNull();
  view.dispose();
});

test("Inbox omits the patch when the Hub withholds approval", async () => {
  const { view } = await reviewOf([], false, "inbox");
  expect(view.root.querySelector("button, pre")).toBeNull();
  view.dispose();
});
