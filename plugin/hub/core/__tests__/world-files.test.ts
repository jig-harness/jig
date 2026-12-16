/**
 * The hub's copy of a pull request's changed files (`world-files.ts`): an
 * open pull request's read lists them at its head and base, a renamed file
 * under both its names; a closed one's read lists none; a listing as long
 * as the forge's limit, one with a row that does not read and one whose
 * request failed are kept as not complete, without names, beside the rest
 * of the read, while a spent quota fails it; the thread inventory's
 * fingerprint does not rest on the files.
 */
import { expect, test } from "bun:test";
import { ok } from "../../../shared/outcome.ts";
import {
  type FailureClass,
  outboundFailure,
} from "../../../shared/outbound/failure.ts";
import type { OutboundRequest } from "../outbound.ts";
import type { UnitContext } from "../unit.ts";
import { filesFact } from "../world-files.ts";
import { worldReader } from "../world-reader.ts";
import { pullDetailsAnswer } from "./fake-ports.ts";

const now = 1_800_000_000_000;
const at = new Date(now).toISOString();
const head = "a".repeat(40);
const base = { ref: "main", sha: "b".repeat(40) };
const comparison = { head, baseRef: base.ref, baseHead: base.sha };
const context: UnitContext = {
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
};
const partition = "repo:owner/project";

/** A reader over pull request #7 in `state`, its file listing `files` or its failure; the requests it was sent. */
function reader(
  state: "open" | "closed",
  files: unknown[] | FailureClass,
  after: object = {},
  extra: {
    merged?: boolean;
    held?: Parameters<ReturnType<typeof worldReader>["read"]>[1]["held"];
  } = {},
) {
  const calls: OutboundRequest[] = [];
  const pull = {
    number: 7,
    updated_at: at,
    title: "Work",
    state,
    merged: extra.merged ?? false,
    draft: false,
    head: { sha: head },
    base,
    labels: [],
  };
  const read = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          calls.push(request);
          if (request.path === "/graphql") return pullDetailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7"))
            body = calls.some((sent) => sent.path.includes("/files?"))
              ? { ...pull, ...after }
              : pull;
          if (request.path.includes("/check-runs?")) body = { check_runs: [] };
          if (request.path.includes("/pulls/7/files?")) {
            if (typeof files === "string")
              return { ok: false, failure: outboundFailure(files, "refused") };
            body = files;
          }
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  return {
    calls,
    read: () =>
      read.read(context, {
        partition,
        target: "pull:7",
        kind: "pull",
        active: false,
        ...(extra.held === undefined ? {} : { held: extra.held }),
      }),
  };
}

test("an open pull request's read keeps its changed files at its head and base, a renamed one under both names", async () => {
  const { calls, read } = reader("open", [
    { filename: "src/a.ts" },
    { filename: "src/b.ts", previous_filename: "src/old-b.ts" },
  ]);
  const answer = await read();
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  expect(answer.value.writes[0]?.facts).toContainEqual({
    fact: "files",
    value: {
      ...comparison,
      names: ["src/a.ts", "src/b.ts", "src/old-b.ts"],
      complete: true,
    },
    version: now,
  });
  expect(
    calls.filter((call) => call.path.includes("/pulls/7/files?")),
  ).toHaveLength(1);
});

test("a closed pull request's read lists no files", async () => {
  const { calls, read } = reader("closed", [{ filename: "src/a.ts" }]);
  const answer = await read();
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  expect(
    answer.value.writes[0]?.facts.some((fact) => fact.fact === "files"),
  ).toBe(false);
  expect(calls.some((call) => call.path.includes("/files?"))).toBe(false);
});

test("a merged pull request's read keeps its changed files without re-reading the header, and reuses them once held complete", async () => {
  const { calls, read } = reader(
    "closed",
    [
      { filename: "src/a.ts" },
      { filename: "src/b.ts", previous_filename: "src/old-b.ts" },
    ],
    {},
    { merged: true },
  );
  const answer = await read();
  expect(answer.ok).toBe(true);
  if (!answer.ok) return;
  expect(answer.value.writes[0]?.facts).toContainEqual({
    fact: "files",
    value: {
      ...comparison,
      names: ["src/a.ts", "src/b.ts", "src/old-b.ts"],
      complete: true,
    },
    version: now,
  });
  expect(
    calls.filter((call) => call.path.includes("/pulls/7/files?")),
  ).toHaveLength(1);
  // A merged PR is immutable: the header is read once, not re-read after files.
  expect(calls.filter((call) => call.path.endsWith("/pulls/7"))).toHaveLength(
    1,
  );

  // Re-reading an already-merged PR whose copy holds complete files skips /files.
  const held = {
    target: "pull:7",
    kind: "pull" as const,
    open: false,
    departed: false,
    copiedAt: now - 10_000,
    confirmedAt: now - 10_000,
    facts: {
      merged: {
        value: true,
        version: now - 10_000,
        copiedAt: now - 10_000,
        confirmedAt: now - 10_000,
      },
      files: {
        value: {
          ...comparison,
          names: ["src/a.ts", "src/b.ts", "src/old-b.ts"],
          complete: true,
        },
        version: now - 10_000,
        copiedAt: now - 10_000,
        confirmedAt: now - 10_000,
      },
    },
  };
  const again = reader(
    "closed",
    [{ filename: "ignored.ts" }],
    {},
    { merged: true, held },
  );
  const reread = await again.read();
  expect(reread.ok).toBe(true);
  if (!reread.ok) return;
  expect(
    again.calls.some((call) => call.path.includes("/pulls/7/files?")),
  ).toBe(false);
  expect(reread.value.writes[0]?.facts).toContainEqual({
    fact: "files",
    value: {
      ...comparison,
      names: ["src/a.ts", "src/b.ts", "src/old-b.ts"],
      complete: true,
    },
    version: now,
  });
});

test("a failed or unreadable listing is kept as not complete, the rest of the read standing", async () => {
  for (const files of [
    [{ filename: "" }],
    "unreachable",
    "unauthorized",
  ] as const) {
    const answer = await reader(
      "open",
      typeof files === "string" ? files : [...files],
    ).read();
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    const facts = answer.value.writes[0]?.facts ?? [];
    expect(facts.find((f) => f.fact === "files")?.value).toMatchObject({
      ...comparison,
      names: [],
      complete: false,
      unread: expect.any(String),
    });
    expect(facts.map((f) => f.fact)).toContain("threadInventory");
    expect(facts.map((f) => f.fact)).toContain("title");
  }
});

test("a push, a base that moved or a retarget while the files are listed leaves the listing unread", async () => {
  for (const after of [
    { head: { sha: "c".repeat(40) } },
    { base: { ...base, sha: "c".repeat(40) } },
    { base: { ...base, ref: "release" } },
  ]) {
    const answer = await reader(
      "open",
      [{ filename: "src/a.ts" }],
      after,
    ).read();
    expect(answer.ok).toBe(true);
    if (!answer.ok) return;
    expect(
      answer.value.writes[0]?.facts.find((f) => f.fact === "files")?.value,
    ).toMatchObject({
      ...comparison,
      names: [],
      complete: false,
      unread: "the pull request moved while its files were listed",
    });
  }
});

test("a spent quota on the listing fails the read", async () => {
  const answer = await reader("open", "rate-limited").read();
  expect(answer.ok).toBe(false);
});

test("a listing as long as the forge lists at most is kept as not complete, without its names", () => {
  const rows = Array.from({ length: 3000 }, (_, i) => ({
    filename: `f${i}`,
  }));
  expect(filesFact(rows, comparison, now).value).toEqual({
    ...comparison,
    names: [],
    complete: false,
  });
  expect(filesFact(rows.slice(1), comparison, now).value).toMatchObject({
    complete: true,
  });
});

test("the thread inventory's fingerprint does not move with the changed files", async () => {
  const inventory = async (files: unknown[]) => {
    const answer = await reader("open", files).read();
    return answer.ok
      ? answer.value.writes[0]?.facts.find((f) => f.fact === "threadInventory")
          ?.value
      : null;
  };
  const before = await inventory([
    { filename: "src/a.ts", patch: "@@ -1 +1 @@" },
  ]);
  expect(before).toBeString();
  expect(
    await inventory([{ filename: "src/b.ts", patch: "@@ -2 +2 @@" }]),
  ).toBe(before);
});
