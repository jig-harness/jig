/** Freezing the cases of a study: what may not leave this machine, and what Git no longer has. */
import { describe, expect, test } from "bun:test";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { settled } from "../pilot/test-pilot.ts";
import { changedPathsReader, type EvidenceReader } from "../readers.ts";
import { AuthorityChanged } from "../run.ts";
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
    expect(frozen?.snapshot.manifest).toMatchObject({
      study: "s-example",
      case: caseNameOf(head),
      evidence: [{ id: "changed_paths", coverage: "complete" }],
    });
  });

  test("stays as an incomplete one, without the text, when its evidence may not leave this machine", async () => {
    const [frozen] = settled(
      await freezeCases(freezer("docs/unix.md"), subject, [chosen(head)]),
    );
    expect(frozen?.snapshot.manifest.evidence).toMatchObject([
      { id: "changed_paths", coverage: "unavailable", digest: null },
    ]);
    expect(
      JSON.stringify([
        frozen?.snapshot.manifest,
        ...(frozen?.snapshot.contents ?? []),
      ]),
    ).not.toContain("docs/unix.md");
  });

  test("keeps an unknown selection eligibility as an incomplete case, though its evidence is whole", async () => {
    const [frozen] = settled(
      await freezeCases(freezer(), subject, [
        { ...chosen(head), eligibility: "unknown" },
      ]),
    );
    expect(frozen?.snapshot.manifest.evidence).toMatchObject([
      { id: "changed_paths", coverage: "complete" },
    ]);
    expect(frozen?.incomplete).toMatchObject({ code: "unknown-selection" });
  });

  test("stops the evidence collection when the caller's signal ends it", async () => {
    const stop = new AbortController();
    const reader: EvidenceReader = {
      name: "changed_paths",
      version: "1",
      read: async (_history, _input, signal) => {
        if (signal?.aborted) throw new Defect("the check was cancelled");
        stop.abort();
        return { coverage: "complete", facts: {} };
      },
    };
    const made = await freezeCases(
      { ...freezer(), readers: [reader] },
      subject,
      [chosen(head)],
      stop.signal,
    );
    expect(made).toMatchObject({ ok: false, failure: { code: "stopped" } });
    expect(made.ok ? "" : made.failure.reason).toContain("was stopped");
  });

  test("stops when a reader ends it, and keeps the cancellation from looking like a defect", async () => {
    const stop = new AbortController();
    const reader: EvidenceReader = {
      name: "changed_paths",
      version: "1",
      read: async () => {
        stop.abort();
        throw new Defect("the check was cancelled");
      },
    };
    const made = await freezeCases(
      { ...freezer(), readers: [reader] },
      subject,
      [chosen(head)],
      stop.signal,
    );
    expect(made).toMatchObject({ ok: false, failure: { code: "stopped" } });
  });

  test("stops a stalled reader promptly when the caller's signal aborts", async () => {
    const stop = new AbortController();
    const stalled: EvidenceReader = {
      name: "changed_paths",
      version: "1",
      read: () => new Promise(() => undefined),
    };
    setTimeout(() => stop.abort(), 50);
    const began = performance.now();
    const made = await freezeCases(
      { ...freezer(), readers: [stalled] },
      subject,
      [chosen(head)],
      stop.signal,
    );
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(made).toMatchObject({ ok: false, failure: { code: "stopped" } });
  });

  test("a grant that no longer holds stops the case before another launch", async () => {
    const lost: EvidenceReader = {
      name: "changed_paths",
      version: "1",
      read: async () => {
        throw new AuthorityChanged({
          code: "denied",
          reason: "the grant was withdrawn",
        });
      },
    };
    const made = await freezeCases({ ...freezer(), readers: [lost] }, subject, [
      chosen(head),
    ]);
    expect(made).toMatchObject({ ok: false, failure: { code: "inference" } });
  });

  test("a runner no longer confined stays an isolation blocker", async () => {
    const lost: EvidenceReader = {
      name: "changed_paths",
      version: "1",
      read: async () => {
        throw new AuthorityChanged({
          code: "not-confined",
          reason: "the runner changed",
        });
      },
    };
    const made = await freezeCases({ ...freezer(), readers: [lost] }, subject, [
      chosen(head),
    ]);
    expect(made).toMatchObject({ ok: false, failure: { code: "isolation" } });
  });

  test("that Git cannot give ends the study, and names the case", async () => {
    const gone = chosen("e".repeat(40));
    const frozen = await freezeCases(freezer(), subject, [chosen(head), gone]);
    expect(frozen).toMatchObject({ ok: false, failure: { code: "evidence" } });
    expect(frozen.ok ? "" : frozen.failure.reason).toContain(gone.case);
  });
});
