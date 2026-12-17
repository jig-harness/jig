/** Freezing the cases of a study: what may not leave this machine, and what Git no longer has. */
import { describe, expect, test } from "bun:test";
import { settled } from "../pilot/test-pilot.ts";
import { changedPathsReader } from "../readers.ts";
import { comparison } from "../test-repo.ts";
import { freezeCases, type Freezer } from "./freeze.ts";
import type { Subject } from "./examine.ts";
import { caseNameOf, type Chosen } from "./select.ts";
import type { Study } from "./study-file.ts";

const subject: Subject = {
  instance: "service-tests",
  paths: ["**"],
  context: ["changed_paths"],
};

const { repo, base, head } = comparison();
const chosen = (at: string): Chosen => ({
  case: caseNameOf(at),
  head: at,
  base,
  at: "2026-01-02T03:04:05.000Z",
  scope: "repository",
  cohort: "ordinary",
  basis: "simulated",
  eligibility: "eligible",
  matches: null,
});
const freezer = (...exact: string[]): Freezer => ({
  study: {
    repository: "example/app",
    git_dir: repo.gitDir,
    observed_at: "2026-01-03T00:00:00Z",
  } as Study,
  token: "s-example",
  readers: [changedPathsReader],
  policy: { version: 1, exact },
});

describe("a frozen case", () => {
  test("holds what its readers found, under the study's name for it", async () => {
    const [frozen] = settled(
      await freezeCases(freezer(), subject, [chosen(head)]),
    );
    expect(frozen?.manifest).toMatchObject({
      study: "s-example",
      case: caseNameOf(head),
      evidence: [{ id: "changed_paths", coverage: "complete" }],
    });
  });

  test("stays as an incomplete one, without the text, when its evidence may not leave this machine", async () => {
    const [frozen] = settled(
      await freezeCases(freezer("docs/unix.md"), subject, [chosen(head)]),
    );
    expect(frozen?.manifest.evidence).toMatchObject([
      { id: "changed_paths", coverage: "unavailable", digest: null },
    ]);
    expect(
      JSON.stringify([frozen?.manifest, ...(frozen?.contents ?? [])]),
    ).not.toContain("docs/unix.md");
  });

  test("that Git cannot give ends the study, and names the case", async () => {
    const gone = chosen("e".repeat(40));
    const frozen = await freezeCases(freezer(), subject, [chosen(head), gone]);
    expect(frozen).toMatchObject({ ok: false, failure: { code: "evidence" } });
    expect(frozen.ok ? "" : frozen.failure.reason).toContain(gone.case);
  });
});
