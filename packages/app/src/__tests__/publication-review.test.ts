import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { PublicationReview } from "../publication-review.ts";
import { until, useDocument } from "./dom.ts";

useDocument();

async function reviewOf(changed: { readonly diff?: string }) {
  const content = {
    commit: "a".repeat(40),
    title: "Say \u202eowt",
    body: "One\n\t<b>two</b>\u001b[2J\u200b",
    files: ["README.md"],
    protectedFiles: [],
    ...changed,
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
  const state = {
    phase: "live",
    scopeEpoch: 1,
    authority: {
      principalKind: "human",
      capabilities: ["work.read", "work.operate"],
    },
  } as unknown as LiveState;
  view.update(state, { section: "work" }, "issue:github.com:12345:7");
  await until(() => view.root.querySelector("button") !== null);
  view.root.querySelector("button")?.click();
  return view;
}

test("what an agent hid in the title, text or change shows as its code point", async () => {
  const view = await reviewOf({ diff: "+safe \u202e\u2028\r\n+next" });
  expect(view.root.querySelector("h3")?.textContent).toBe("Say ‹U+202E›owt");
  expect(view.root.querySelector(".publication-text")?.textContent).toBe(
    "One\n\t<b>two</b>‹U+001B›[2J‹U+200B›",
  );
  expect(view.root.querySelector("pre")?.textContent).toBe(
    "+safe ‹U+202E›‹U+2028›‹U+000D›\n+next",
  );
  expect(view.root.querySelector("b")).toBeNull();
  view.dispose();
});

test("a change that is not shown says so", async () => {
  const view = await reviewOf({});
  expect(view.root.querySelector("pre")).toBeNull();
  expect(view.root.textContent).toContain("The change is not shown");
  view.dispose();
});

test("a file whose change git does not show is said to be missing", async () => {
  const binary = "Binary files a/x.ts and b/x.ts differ";
  const note = "Some files are not plain text";
  const hidden = await reviewOf({ diff: `${binary}\n` });
  expect(hidden.root.textContent).toContain(note);
  const quoted = await reviewOf({ diff: `+${binary}\n` });
  expect(quoted.root.textContent).not.toContain(note);
  hidden.dispose();
  quoted.dispose();
});
