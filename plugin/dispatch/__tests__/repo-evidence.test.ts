/**
 * What a repository's reads hand the line's evidence (`repo-evidence.ts`):
 * only files read at the head and base the forge lists now say what a pull
 * request changes, and each read that fell short gives its own reason.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { personPickupHolds } from "../lib/person-pickup-holds.ts";
import { repoEvidence } from "../lib/repo-evidence.ts";
import type { FilesObservation } from "../lib/sources/pr-files.ts";
import { statePath } from "../lib/state.ts";
import { REPO } from "./line-fixtures.ts";

type Read = FilesObservation["evidence"][number];

const at = { readAt: "2026-11-03T16:45:00.000Z", ageMs: 0 };
const gathered = (fields: Partial<Parameters<typeof repoEvidence>[0]> = {}) =>
  repoEvidence({
    slug: REPO,
    open: [],
    pickups: [],
    claimed: null,
    ...fields,
  });

describe("what the evidence takes from a tick's reads", () => {
  it("takes files of the current comparison only, and the reason for the rest", () => {
    const evidence: Read[] = [
      { pr: 1, status: "fresh", files: ["a.ts"], ...at },
      { pr: 2, status: "cached", files: ["b.ts"], ...at },
      { pr: 3, status: "aged", files: ["c.ts"], reason: "read limit", ...at },
      { pr: 4, status: "unread", reason: "the forge refused" },
    ];
    const { files, filesMissing } = gathered({ prFiles: { evidence } });
    expect([...files.keys()]).toEqual([1, 2]);
    expect([...filesMissing]).toEqual([
      [3, "read limit"],
      [4, "the forge refused"],
    ]);
  });

  it("gives the catalog's own reason and the listing's", () => {
    const { catalogMissing, openMissing } = gathered({
      openUnread: "the forge is down",
      overlap: { catalog: null, catalogMissing: "the catalog has no areas" },
    });
    expect([catalogMissing, openMissing]).toEqual([
      "the catalog has no areas",
      "the forge is down",
    ]);
    expect(gathered().openMissing).toContain("lacks it");
  });
});

describe("the pickup holds", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "jig-repo-evidence-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("say why they did not read", () => {
    const path = statePath(root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not a database, and longer than a header".repeat(20));
    const read = personPickupHolds(REPO, root);
    if (read.ok) throw new Error("the holds read");
    const { holds, holdsMissing } = gathered({ root });
    expect(holds).toBeNull();
    expect(holdsMissing).toContain(read.failure.reason);
  });
});
