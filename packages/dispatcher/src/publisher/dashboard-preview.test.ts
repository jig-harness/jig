import { expect, test } from "bun:test";
import { previewOf } from "./dashboard-preview.ts";

test("the approved digest binds the complete review, including the exact title and body", () => {
  const draft = {
    commit: "a".repeat(40),
    title: "Handle retries",
    body: "Wait before retrying",
    files: [
      ".github/workflows/test.yml",
      "src/hooks/check.ts",
      "src/retry.ts",
    ].map((path) => ({ path, change: "M" })),
  };
  const config =
    "pull_requests: { merge: { protected_paths: ['src/retry.ts'] } }";
  const first = previewOf(draft, config, "+sleep(ms)");
  expect(first?.protectedFiles).toEqual(draft.files.map(({ path }) => path));
  expect(first?.digest).not.toEqual(
    previewOf({ ...draft, body: "Push immediately" }, config, "+sleep(ms)")
      ?.digest,
  );
  expect(first?.digest).not.toEqual(
    previewOf(draft, config, "+push()")?.digest,
  );
  expect(previewOf(draft, undefined, "a".repeat(24_577))?.diff).toBeUndefined();
  expect(
    previewOf({ ...draft, files: Array(51).fill(draft.files[0]) }, config, ""),
  ).toBeUndefined();
  expect(previewOf(draft, "pull_requests: [", "")?.protectedFiles).toEqual(
    draft.files.map(({ path }) => path),
  );
  for (const cut of [{ title: "Fix \ud83d" }, { body: "Fix \ud83d" }])
    expect(previewOf({ ...draft, ...cut }, config, "")).toBeUndefined();
});
