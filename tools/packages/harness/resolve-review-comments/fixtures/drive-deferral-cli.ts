import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";
import { fakeForge } from "../deferred-forge.ts";
import { persistedTracker } from "../persisted-tracker.ts";
import * as adapters from "../../../../../packages/harness/src/shared/tracker/index.ts";
import * as prBody from "../../../../../packages/harness/src/skills/resolve-review-comments/lib/pr-body.ts";

const capture = process.env.JIG_TEST_DEFERRAL_CAPTURE;
if (capture === undefined) throw new Error("missing capture path");
const forge = fakeForge("");
const existing = process.env.JIG_TEST_DEFERRAL_EXISTING_LABELS;
const existingBatch =
  existing === undefined
    ? null
    : {
        id: "#43",
        identifier: "#43",
        title: "Deferred findings (PR #42, bug)",
        description:
          "<!-- defer-batch-key: repo=example/project pr=42 type=bug -->\n\n## Entries\n",
        url: "https://github.com/example/project/issues/43",
        state: { name: "Backlog", type: "backlog" as const },
        labels: existing.split(",").filter(Boolean),
        nativeType: null,
        isEpic: false,
        type: "bug",
        priority: 3,
        size: "small",
        parent: null,
        children: [],
        assignee: null,
        project: null,
      };
const tracker = persistedTracker({
  searchIssues: async () => (existingBatch === null ? [] : [existingBatch]),
  getIssue: async (key: string) =>
    existingBatch !== null && key === existingBatch.identifier
      ? existingBatch
      : null,
  async createIssue(issue) {
    await Bun.write(capture, issue.description);
    return { identifier: "#43", url: "https://github.com/example/project/issues/43" };
  },
  async updateIssue(_key, patch) {
    if (existingBatch !== null)
      existingBatch.labels = [
        ...new Set([...existingBatch.labels, ...(patch.addLabels ?? [])]),
      ];
    await Bun.write(capture, JSON.stringify(patch));
  },
} as Tracker);
const bodyWrite = forge.write;
const bodyRead = forge.read;
forge.read = async () => {
  appendFileSync(`${capture}.calls`, "read\n");
  return bodyRead();
};
forge.write = async (pr, body) => {
  appendFileSync(`${capture}.calls`, "write\n");
  await bodyWrite(pr, body);
  await Bun.write(capture, body);
};
mock.module("../../../../../packages/harness/src/shared/tracker/index.ts", () => ({
  ...adapters,
  openTracker: () => tracker,
}));
mock.module("../../../../../packages/harness/src/skills/resolve-review-comments/lib/pr-body.ts", () => ({
  ...prBody,
  ghPrBodyForge: () => forge,
}));
