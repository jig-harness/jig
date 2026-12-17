/** The `changed_paths` reader gives the whole list or says it has none. */
import { describe, expect, it } from "bun:test";
import { failed, ok } from "../../plugin/shared/outcome.ts";
import type { CaseInput } from "./contract.ts";
import type { ChangedPath, History } from "./history.ts";
import { changedPathsReader } from "./readers.ts";

const input: CaseInput = {
  study: "pilot",
  instance: "service-tests",
  case: "D",
  repository: "example/app",
  base: "1".repeat(40),
  head: "2".repeat(40),
  scope: "services/example",
  observedAt: "2026-12-16T00:00:00.000Z",
  required: ["changed_paths"],
};

const history = (changes: ReturnType<History["changedPaths"]>): History => ({
  base: input.base,
  head: input.head,
  trees: { base: "3".repeat(40), head: "4".repeat(40) },
  gitVersion: "2.53.0",
  changedPaths: () => changes,
  listFiles: async () => ok([]),
  readFile: async () => failed("not-found", "no such file"),
  readFiles: async () => ok(new Map()),
  gitFailure: () => null,
  close: () => undefined,
});

describe("changedPathsReader", () => {
  it("states every change as facts, under the name a response cites", async () => {
    const changes: ChangedPath[] = [
      { status: "modified", path: "a.ts" },
      { status: "renamed", path: "c.ts", from: "b.ts" },
    ];
    const read = changedPathsReader.read(
      history(Promise.resolve(ok(changes))),
      input,
    );
    expect(changedPathsReader.name).toBe("changed_paths");
    expect(await read).toEqual({ coverage: "complete", facts: { changes } });
  });

  it("is unavailable, with the reason, when the list could not be read", async () => {
    const reason = "example/app: a changed path is not valid UTF-8";
    const read = changedPathsReader.read(
      history(Promise.resolve(failed("unreadable", reason))),
      input,
    );
    expect(await read).toEqual({ coverage: "unavailable", gap: reason });
  });
});
