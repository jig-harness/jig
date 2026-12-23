/** The `gh pr view` fixture answer for one pull request, shared by the drive-pr suites. */
import type { Fixture } from "./drive-pr-fixture-shape.ts";

/** Build the fixture `pr-view.json` object for `f`, at `oid` and `baseOid`. */
export function prViewFixture(
  f: Fixture,
  oid: string,
  baseOid: string,
  mergeable?: string,
  state?: string | null,
  isDraftOverride?: boolean,
) {
  return {
    id: f.pullRequestId ?? "PR_999",
    number: 999,
    state: state !== undefined ? state : (f.prState ?? "OPEN"),
    // `null` (not omitted) models GitHub answering the field WITH a null
    // value — the partial-response shape the draft gate must refuse rather
    // than read as "Ready for review". `isDraftAbsent` models the field
    // OMITTED entirely, a distinct wire shape from `null`: `undefined` here
    // relies on `JSON.stringify` dropping an `undefined`-valued key from its
    // output, which is what actually serialises the key away.
    isDraft:
      isDraftOverride !== undefined
        ? isDraftOverride
        : f.isDraftAbsent
          ? undefined
          : f.isDraft === null
            ? null
            : (f.isDraft ?? false),
    headRefOid: oid,
    headRefName: f.headRefName ?? "feature/ENG-9999-probe",
    body: f.body ?? "",
    updatedAt: "2026-09-10T10:00:00Z",
    closingIssuesReferences: (f.closingIssuesReferences ?? []).map((ref) => ({
      number: ref.number,
      repository: {
        nameWithOwner: ref.repository ?? "example-org/example-repo",
      },
    })),
    closingIssuesReferencesPageNext: f.closingReferencesIncomplete === true,
    // `null`, not omitted: models GitHub answering the field but with no value,
    // which the drive.ts fallback message (not a guessed "develop") survives.
    baseRefName: f.baseRefNameMissing ? null : "develop",
    baseRefOid: f.baseRecorded ?? baseOid,
    baseRef: { target: { oid: baseOid } },
    mergeable: mergeable ?? f.mergeable ?? "MERGEABLE",
    // `null` models the same partial-response shape as `baseRefName` above:
    // answered, but with no value. Both are REPORTED fields, never branched
    // on, so neither is validated — see the mergeStateStatus test below.
    mergeStateStatus: f.mergeStateStatusMissing
      ? null
      : (f.mergeStateStatus ?? "CLEAN"),
    labels: f.ciHeld ? [{ name: "ci:hold" }] : [],
    headRepositoryOwner: { login: f.headRepoOwner ?? "example-org" },
    headRepository: { name: "example-repo" },
    nameWithOwner: "example-org/example-repo",
    url: "https://github.com/example-org/example-repo/pull/999",
    ...(f.createdAt === undefined ? {} : { createdAt: f.createdAt }),
  };
}
