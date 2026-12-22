import { expect, test } from "bun:test";
import { createPrioritiesCache } from "../github-priorities-record.ts";

const answer = (text: string) => ({
  prioritiesRecord: { text, isTruncated: false },
});

test("a read that started earlier does not replace a later one", () => {
  const cache = createPrioritiesCache();
  const keep = cache.keep("repository");
  keep(answer("later"), [], { startedAtMs: 20 });
  keep(answer("earlier"), [], { startedAtMs: 10 });
  expect(cache.get("repository")).toEqual({ kind: "text", text: "later" });
  keep(answer("latest"), [], { startedAtMs: 30 });
  expect(cache.get("repository")).toEqual({ kind: "text", text: "latest" });
});
