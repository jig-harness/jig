/**
 * An epic whose sub-issues are all finished closes only on a clean ACCEPT
 * verdict, or on a recorded waiver where no review judged it. Covers the
 * decision (`reconcileParentStatus`), the input check, the acceptance read
 * from the parent's write-verified comments, and the script end to end.
 */

import { scriptArgs } from "../skill-script.ts";
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  type AnswersInput,
  acceptanceFromComments,
  listingFromAnswers,
  withEpicFact,
} from "../../../../packages/harness/src/skills/do-item/lib/reconcile-answers.ts";
import {
  isReconcileInputShape,
  reconcileParentStatus,
} from "../../../../packages/harness/src/skills/do-item/reconcile_parent_status.ts";
import {
  DEFAULT_VOCABULARY,
  type EpicAcceptanceFact,
  type ReconcileChildInput,
  type ReconcileInput,
} from "../../../../packages/harness/src/shared/pickup/epic-child.ts";
import {
  comment,
  verdictComment,
  waiverComment,
} from "../../../../plugin/shared/__tests__/tracker/acceptance-comments.ts";
import { gitCleanEnv } from "./scripts-harness.ts";

const DONE: ReconcileChildInput = {
  state: { name: "Done", type: "completed" },
  labels: [],
};

const finished = (extra: Partial<ReconcileInput> = {}): ReconcileInput => ({
  parentLabels: [],
  children: [DONE],
  ...extra,
});

const fact = (
  verdict: EpicAcceptanceFact["verdict"],
  waived = false,
): EpicAcceptanceFact => ({ verdict, waived });

/** The `parentIsEpic` spellings an epic can arrive with. */
const EPIC_FORMS: Array<[string, Partial<ReconcileInput>]> = [
  ["parentIsEpic: true", { parentIsEpic: true }],
  ["parentIsEpic omitted", {}],
];

describe.each(EPIC_FORMS)(
  "an epic with every child finished (%s)",
  (_n, form) => {
    const decide = (
      acceptance: EpicAcceptanceFact | undefined,
      extra: Partial<ReconcileInput> = {},
    ) =>
      reconcileParentStatus(
        finished({
          ...form,
          ...extra,
          ...(acceptance === undefined ? {} : { acceptance }),
        }),
      );

    it("requires acceptance when none is supplied", () => {
      expect(decide(undefined)).toEqual({
        verdict: "acceptance_required",
        parentState: null,
        parentStateName: null,
        reason: expect.stringContaining("/jig:accept-epic"),
      });
    });

    it("requires acceptance when there is no verdict and no waiver", () => {
      expect(decide(fact(null))).toMatchObject({
        verdict: "acceptance_required",
        parentState: null,
      });
    });

    describe.each([
      [
        "REJECT",
        "acceptance_required",
        ["REJECT", "a waiver cannot override it", "/jig:accept-epic"],
      ],
      [
        "invalid",
        "acceptance_required",
        [
          "newest acceptance verdict is invalid",
          "no older verdict is trusted",
          "/jig:accept-epic",
        ],
      ],
      [
        "ACCEPT-WITH-FOLLOWUPS",
        "followups_required",
        [
          "its main promise works",
          "epic-sweep.ts --settle-followups",
          "closes the epic on their confirmation",
        ],
      ],
    ] as const)("after a newest verdict of %s", (newest, outcome, says) => {
      it.each([false, true])(
        "never sets a status and says what is owed, waived: %p",
        (waived) => {
          const r = decide(fact(newest, waived));
          expect(r).toMatchObject({
            verdict: outcome,
            parentState: null,
            parentStateName: null,
          });
          for (const text of says) expect(r.reason).toContain(text);
        },
      );
    });

    it.each([false, true])(
      "sets done on a clean ACCEPT, waived: %p",
      (waived) => {
        expect(decide(fact("ACCEPT", waived))).toMatchObject({
          verdict: "set_status",
          parentState: "done",
          parentStateName: "Done",
        });
      },
    );

    it("sets done on a waiver where no review judged the epic", () => {
      expect(decide(fact(null, true))).toMatchObject({
        verdict: "set_status",
        parentState: "done",
      });
    });

    it("still caps a clean ACCEPT at ops_pending when the parent carries manual-ops", () => {
      for (const acceptance of [fact("ACCEPT"), fact(null, true)])
        expect(
          decide(acceptance, { parentLabels: ["manual-ops"] }),
        ).toMatchObject({ verdict: "set_status", parentState: "ops_pending" });
    });

    it("still caps a clean ACCEPT at do_item.post_merge_state", () => {
      for (const acceptance of [fact("ACCEPT"), fact(null, true)])
        for (const postMergeState of ["in_review", "ops_pending"] as const) {
          const r = reconcileParentStatus(finished({ ...form, acceptance }), {
            ...DEFAULT_VOCABULARY,
            postMergeState,
          });
          expect(r).toMatchObject({
            verdict: "set_status",
            parentState: postMergeState,
          });
          expect(r.reason).toContain("do_item.post_merge_state");
        }
    });

    it("keeps manual-ops and the post-merge cap from loosening a refused acceptance", () => {
      const r = reconcileParentStatus(
        finished({
          ...form,
          parentLabels: ["manual-ops"],
          acceptance: fact("REJECT"),
        }),
        { ...DEFAULT_VOCABULARY, postMergeState: "in_review" },
      );
      expect(r).toMatchObject({
        verdict: "acceptance_required",
        parentState: null,
      });
    });

    it("treats a parent with no sub-issues like one whose sub-issues are all finished", () => {
      expect(
        reconcileParentStatus({ ...form, parentLabels: [], children: [] }),
      ).toMatchObject({ verdict: "acceptance_required", parentState: null });
      expect(
        reconcileParentStatus({
          ...form,
          parentLabels: [],
          children: [],
          acceptance: fact("ACCEPT"),
        }),
      ).toMatchObject({ verdict: "set_status", parentState: "done" });
    });

    it("lets the listing failure win over any acceptance", () => {
      for (const acceptance of [
        fact("ACCEPT"),
        fact("REJECT"),
        fact(null, true),
      ])
        for (const failure of [{ found: false }, { truncated: true }])
          expect(decide(acceptance, failure)).toMatchObject({
            verdict: "listing_failed",
            parentState: null,
          });
    });
  },
);

describe("a parent that is not an epic", () => {
  const acceptances: Array<EpicAcceptanceFact | undefined> = [
    undefined,
    fact(null),
    fact(null, true),
    fact("ACCEPT"),
    fact("ACCEPT-WITH-FOLLOWUPS", true),
    fact("REJECT", true),
    fact("invalid"),
  ];

  it.each(acceptances)(
    "keeps its own rules whatever the acceptance is (%p)",
    (acceptance) => {
      const input = finished({
        parentIsEpic: false,
        ...(acceptance === undefined ? {} : { acceptance }),
      });
      expect(reconcileParentStatus(input)).toMatchObject({
        verdict: "set_status",
        parentState: "done",
      });
      expect(
        reconcileParentStatus({ ...input, parentLabels: ["manual-ops"] }),
      ).toMatchObject({ verdict: "set_status", parentState: "ops_pending" });
      expect(
        reconcileParentStatus(input, {
          ...DEFAULT_VOCABULARY,
          postMergeState: "in_review",
        }),
      ).toMatchObject({ verdict: "set_status", parentState: "in_review" });
    },
  );
});

describe("the other outcomes ignore the acceptance", () => {
  const tail: ReconcileChildInput = {
    state: { name: "Todo", type: "unstarted" },
    labels: ["pr-followup"],
  };
  const active: ReconcileChildInput = {
    state: { name: "In Progress", type: "started" },
    labels: [],
  };
  const parked: ReconcileChildInput = {
    state: { name: "In Review", type: "started" },
    labels: [],
  };

  it.each([
    ["extractable tails", tail, "extract_and_close_eligible"],
    ["active work", active, "keep_in_progress"],
    ["parked work", parked, "set_status"],
  ] as const)(
    "%s keeps its verdict under any acceptance",
    (_n, child, verdict) => {
      for (const acceptance of [undefined, fact("REJECT"), fact("ACCEPT")]) {
        const r = reconcileParentStatus(
          finished({
            children: [DONE, child],
            ...(acceptance === undefined ? {} : { acceptance }),
          }),
        );
        expect(r.verdict).toBe(verdict);
      }
    },
  );

  it("points the tails' reason at /jig:accept-epic and the sweep that closes on its verdict", () => {
    const r = reconcileParentStatus(finished({ children: [DONE, tail] }));
    expect(r.reason).toContain("/jig:accept-epic");
    expect(r.reason).toContain("epic-sweep.ts --settle-followups");
    expect(r.reason).toContain("Now: leave the epic open.");
    expect(r.reason).toContain("--accept");
  });

  it("mentions the settlement an epic with open work may take on its verdict", () => {
    const reason = (acceptance: EpicAcceptanceFact, child = active) =>
      reconcileParentStatus(finished({ children: [DONE, child], acceptance }))
        .reason;
    const followups = fact("ACCEPT-WITH-FOLLOWUPS");
    expect(reason(followups)).toContain("epic-sweep.ts --settle-followups");
    expect(reason(followups, parked)).toContain("--settle-followups");
    expect(reason(fact("REJECT"))).not.toContain("--settle-followups");
    expect(reason({ ...followups, unread: true })).not.toContain(
      "--settle-followups",
    );
  });

  it("keeps the manual-ops and post-merge sentences of the tails' reason", () => {
    const manual = reconcileParentStatus(
      finished({ children: [tail], parentLabels: ["manual-ops"] }),
    );
    expect(manual.reason).toContain("the PARENT itself carries manual-ops");
    expect(manual.reason).toContain('transition it to "Ops Pending"');
    const capped = reconcileParentStatus(finished({ children: [tail] }), {
      ...DEFAULT_VOCABULARY,
      postMergeState: "in_review",
    });
    expect(capped.reason).toContain('do_item.post_merge_state "In Review"');
  });
});

describe("the acceptance in the input shape", () => {
  const shaped = (acceptance: unknown) =>
    isReconcileInputShape({ parentLabels: [], children: [], acceptance });

  it("accepts an absent acceptance and every known verdict or null", () => {
    expect(isReconcileInputShape({ parentLabels: [], children: [] })).toBe(
      true,
    );
    for (const verdict of [
      null,
      "ACCEPT",
      "ACCEPT-WITH-FOLLOWUPS",
      "REJECT",
      "invalid",
    ])
      for (const waived of [true, false])
        expect(shaped({ verdict, waived })).toBe(true);
  });

  it.each([
    ["an unknown verdict", { verdict: "MAYBE", waived: false }],
    ["a lower-case verdict", { verdict: "accept", waived: false }],
    ["a numeric verdict", { verdict: 1, waived: false }],
    ["a missing verdict", { waived: false }],
    ["an undefined verdict", { verdict: undefined, waived: false }],
    ["a missing waived", { verdict: "ACCEPT" }],
    ["a string waived", { verdict: "ACCEPT", waived: "true" }],
    ["a null waived", { verdict: null, waived: null }],
    ["a string unread", { verdict: null, waived: false, unread: "no" }],
    ["a non-string detail", { verdict: "invalid", waived: false, detail: 7 }],
    ["a null acceptance", null],
    ["an array acceptance", []],
    ["a string acceptance", "ACCEPT"],
  ])("refuses %s", (_n, acceptance) => {
    expect(shaped(acceptance)).toBe(false);
  });
});

describe("acceptanceFromComments", () => {
  const read = (comments: unknown) => acceptanceFromComments(comments, "ENG-1");
  const verdict = (
    v: Parameters<typeof verdictComment>[0],
    minute: number,
    fields: Parameters<typeof verdictComment>[2] = {},
  ) => verdictComment(v, minute, { key: "ENG-1", ...fields });

  it("reads no comments as no verdict and no waiver", () => {
    expect(read([])).toEqual(fact(null));
    expect(read([comment("looks good", 1)])).toEqual(fact(null));
  });

  it("reads a clean ACCEPT with its metadata", () => {
    expect(read([verdict("ACCEPT", 1)])).toEqual(fact("ACCEPT"));
  });

  it("reads an ACCEPT-WITH-FOLLOWUPS and a REJECT", () => {
    expect(read([verdict("ACCEPT-WITH-FOLLOWUPS", 1)])).toEqual(
      fact("ACCEPT-WITH-FOLLOWUPS"),
    );
    expect(read([verdict("REJECT", 1)])).toEqual(fact("REJECT"));
  });

  it("does not read an ACCEPT without the metadata envelope as clean", () => {
    expect(read([verdict("ACCEPT", 1, { withMeta: false })])).toMatchObject({
      ...fact("invalid"),
      detail: expect.any(String),
    });
  });

  it("reports a REJECT without metadata as REJECT, not invalid", () => {
    expect(read([verdict("REJECT", 1, { withMeta: false })])).toEqual(
      fact("REJECT"),
    );
  });

  it("does not read an edited ACCEPT as clean", () => {
    const edited = verdict("ACCEPT", 1, {
      editedAt: "2026-12-01T05:00:00.000Z",
    });
    expect(read([edited])).toMatchObject({
      ...fact("invalid"),
      detail: expect.any(String),
    });
  });

  it("does not read a verdict recorded for another epic as clean", () => {
    expect(read([verdictComment("ACCEPT", 1, { key: "ENG-2" })])).toMatchObject(
      {
        ...fact("invalid"),
        detail: expect.any(String),
      },
    );
  });

  it("reads the newest verdict whatever the list order", () => {
    const older = verdict("ACCEPT", 1);
    const newer = verdict("REJECT", 5);
    expect(read([older, newer])).toEqual(fact("REJECT"));
    expect(read([newer, older])).toEqual(fact("REJECT"));
    expect(read([verdict("REJECT", 1), verdict("ACCEPT", 5)])).toEqual(
      fact("ACCEPT"),
    );
  });

  it("reads a newest verdict whose author cannot be verified as invalid, hiding an older ACCEPT", () => {
    const unverified = verdict("ACCEPT", 5, {
      trusted: false,
      unverifiedAuthority: true,
      authorRepositoryWriter: null,
    });
    expect(read([verdict("ACCEPT", 1), unverified])).toMatchObject({
      ...fact("invalid"),
      detail: expect.any(String),
    });
  });

  it("ignores a verdict from a verified non-writer", () => {
    const outsider = verdict("REJECT", 5, {
      trusted: false,
      authorRepositoryWriter: false,
    });
    expect(read([verdict("ACCEPT", 1), outsider])).toEqual(fact("ACCEPT"));
    expect(read([outsider])).toEqual(fact(null));
  });

  it("reads a recorded waiver from a verified writer", () => {
    expect(read([waiverComment(1)])).toEqual(fact(null, true));
  });

  it("keeps a waiver beside the verdict it cannot override", () => {
    expect(read([verdict("REJECT", 1), waiverComment(2)])).toEqual(
      fact("REJECT", true),
    );
    expect(read([verdict("ACCEPT", 1), waiverComment(2)])).toEqual(
      fact("ACCEPT", true),
    );
  });

  it("ignores a waiver from a non-writer", () => {
    expect(
      read([
        waiverComment(1, { trusted: false, authorRepositoryWriter: false }),
      ]),
    ).toEqual(fact(null));
  });

  it("says a waiver whose author cannot be verified was seen, without counting it", () => {
    const unverified = waiverComment(1, {
      trusted: false,
      unverifiedAuthority: true,
      authorRepositoryWriter: null,
    });
    const r = read([unverified]);
    expect(r).toMatchObject(fact(null));
    expect(r.detail).toContain("could not be verified");
    expect(read([unverified, waiverComment(2)])).toEqual(fact(null, true));
  });

  const good = () => verdict("ACCEPT", 1);
  it.each([
    ["null", null],
    ["a string", "[]"],
    ["an object", {}],
    ["an entry that is not an object", [good(), 7]],
    ["an entry without a body", [{ ...good(), body: undefined }]],
    ["a non-string body", [{ ...good(), body: 7 }]],
    ["an entry without createdAt", [{ ...good(), createdAt: undefined }]],
    ["a non-string createdAt", [{ ...good(), createdAt: 7 }]],
    ["an entry without trusted", [{ ...good(), trusted: undefined }]],
    ["a non-boolean trusted", [{ ...good(), trusted: "yes" }]],
    [
      "a non-boolean unverifiedAuthority",
      [{ ...good(), unverifiedAuthority: "no" }],
    ],
    [
      "a non-boolean authorRepositoryWriter",
      [{ ...good(), authorRepositoryWriter: "yes" }],
    ],
    ["a non-boolean ownReadBack", [{ ...good(), ownReadBack: 1 }]],
    ["a non-string editedAt", [{ ...good(), editedAt: 5 }]],
    ["a non-string url", [{ ...good(), url: 5 }]],
  ])("fails closed on %s", (_n, comments) => {
    expect(read(comments)).toMatchObject({ ...fact("invalid"), unread: true });
  });

  it("never counts a waiver beside malformed comments", () => {
    expect(read([waiverComment(1), 7])).toMatchObject({
      ...fact("invalid"),
      unread: true,
    });
  });
});

describe("withEpicFact", () => {
  const labels = { ...DEFAULT_VOCABULARY.labels, epicTypes: ["Epic"] };
  const listing = (extra: Partial<ReconcileInput>) =>
    withEpicFact(finished(extra), labels).parentIsEpic;

  it("reads an epic from its label or native type, and an ordinary parent from neither", () => {
    expect(listing({ parentLabels: ["EPIC"] })).toBe(true);
    expect(listing({ parentNativeType: "epic" })).toBe(true);
    expect(
      listing({ parentLabels: ["feature"], parentNativeType: "Story" }),
    ).toBe(false);
  });

  it("stays unknown where epics are told by type and no type was read", () => {
    for (const parentNativeType of [null, undefined, "", " "])
      expect(
        listing({
          parentLabels: ["feature"],
          ...(parentNativeType === undefined ? {} : { parentNativeType }),
        }),
      ).toBeUndefined();
    const held = reconcileParentStatus(
      withEpicFact(finished({ parentNativeType: null }), labels),
    );
    expect(held).toMatchObject({
      verdict: "acceptance_required",
      parentState: null,
    });
    expect(held.reason).toContain("native type");
  });

  it("needs no type where epics are told by label alone", () => {
    expect(
      withEpicFact(finished({ parentLabels: ["feature"] }), {
        ...labels,
        epicTypes: [],
      }).parentIsEpic,
    ).toBe(false);
  });

  it("keeps what the answers say", () => {
    expect(listing({ parentIsEpic: true })).toBe(true);
    expect(listing({ parentIsEpic: false, parentLabels: ["epic"] })).toBe(
      false,
    );
  });
});

describe("the acceptance carried by the tracker's answers", () => {
  const answer = (identifier: string, name: string, type: string) => ({
    found: true,
    identifier,
    state: { name, type },
    labels: [] as string[],
    nativeType: null,
  });
  const whole = (comments?: AnswersInput["comments"]): AnswersInput => ({
    issue: "ENG-1",
    parent: { ...answer("ENG-1", "In Progress", "started"), labels: ["epic"] },
    children: { "ENG-2": answer("ENG-2", "Done", "completed") },
    complete: true,
    ...(comments === undefined ? {} : { comments }),
  });
  const decide = (comments?: AnswersInput["comments"]) =>
    reconcileParentStatus(listingFromAnswers(whole(comments)));

  it("leaves the acceptance out when no comments were supplied", () => {
    expect(listingFromAnswers(whole())).not.toHaveProperty("acceptance");
    expect(decide().verdict).toBe("acceptance_required");
  });

  it("populates it from supplied comments", () => {
    expect(
      listingFromAnswers(
        whole([verdictComment("ACCEPT", 1, { key: "ENG-1" })]),
      ),
    ).toMatchObject({ acceptance: fact("ACCEPT") });
    expect(listingFromAnswers(whole([]))).toMatchObject({
      acceptance: fact(null),
    });
  });

  it("closes an epic on a clean ACCEPT and refuses it on every other reading", () => {
    const at = (v: Parameters<typeof verdictComment>[0], m = 1) =>
      verdictComment(v, m, { key: "ENG-1" });
    expect(decide([at("ACCEPT")])).toMatchObject({
      verdict: "set_status",
      parentState: "done",
    });
    expect(decide([waiverComment(1)])).toMatchObject({
      verdict: "set_status",
      parentState: "done",
    });
    expect(decide([at("ACCEPT-WITH-FOLLOWUPS")]).verdict).toBe(
      "followups_required",
    );
    expect(decide([at("REJECT"), waiverComment(2)]).verdict).toBe(
      "acceptance_required",
    );
    expect(decide([at("ACCEPT", 1), at("REJECT", 2)]).verdict).toBe(
      "acceptance_required",
    );
    expect(
      decide([verdictComment("ACCEPT", 1, { key: "ENG-1", withMeta: false })])
        .verdict,
    ).toBe("acceptance_required");
    expect(decide([]).verdict).toBe("acceptance_required");
  });

  it("fails closed when the comments could not be read", () => {
    const r = decide(null);
    expect(r).toMatchObject({ verdict: "acceptance_required" });
    expect(r.reason).toContain("comments could not be read");
    expect(r.reason).not.toContain("verdict is invalid");
  });

  it("names why the newest verdict is invalid", () => {
    const edited = verdictComment("ACCEPT", 1, {
      key: "ENG-1",
      editedAt: "2026-12-01T05:00:00.000Z",
    });
    const r = decide([edited]);
    expect(r.verdict).toBe("acceptance_required");
    expect(r.reason).toContain("was edited after posting");
  });

  it("tells an acceptance that was not supplied from one that is missing", () => {
    expect(decide().reason).toContain("was not supplied");
    expect(decide([]).reason).toContain("no recorded waiver");
  });

  it("rolls up an ordinary parent whose answers carry no comments", () => {
    const input = whole();
    input.parent = {
      ...answer("ENG-1", "In Progress", "started"),
      labels: ["feature"],
      isEpic: false,
    };
    expect(reconcileParentStatus(listingFromAnswers(input))).toMatchObject({
      verdict: "set_status",
      parentState: "done",
    });
  });

  it("keeps a failed listing a failed listing", () => {
    const input = whole([verdictComment("ACCEPT", 1, { key: "ENG-1" })]);
    input.complete = false;
    expect(reconcileParentStatus(listingFromAnswers(input)).verdict).toBe(
      "listing_failed",
    );
  });
});

describe("reconcile_parent_status.ts end to end", () => {
  const run = (input: unknown, overlay?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "jig-reconcile-acceptance-"));
    try {
      const file = join(dir, "reconcile-input.json");
      writeFileSync(file, JSON.stringify(input));
      return spawnSync(
        process.execPath,
        [...scriptArgs("do-item/reconcile_parent_status"), "--input", file],
        {
          encoding: "utf8",
          timeout: 30_000,
          env: {
            ...gitCleanEnv(),
            ...(overlay === undefined ? {} : { JIG_OVERLAY: overlay }),
          },
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const answers = (comments?: unknown) => ({
    issue: "ENG-1",
    parent: {
      found: true,
      identifier: "ENG-1",
      state: { name: "In Progress", type: "started" },
      labels: ["epic"],
      nativeType: null,
    },
    children: {
      "ENG-2": {
        found: true,
        identifier: "ENG-2",
        state: { name: "Done", type: "completed" },
        labels: [],
        nativeType: null,
      },
    },
    complete: true,
    ...(comments === undefined ? {} : { comments }),
  });
  const decided = (input: unknown, overlay?: string) => {
    const r = run(input, overlay);
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      0,
    );
    return JSON.parse(r.stdout) as {
      verdict: string;
      parentState: string | null;
      reason: string;
    };
  };

  it("closes on a clean ACCEPT read from the comments", () => {
    expect(
      decided(answers([verdictComment("ACCEPT", 1, { key: "ENG-1" })])),
    ).toMatchObject({ verdict: "set_status", parentState: "done" });
  });

  it("closes on a waiver where no review judged the epic", () => {
    expect(decided(answers([waiverComment(1)]))).toMatchObject({
      verdict: "set_status",
      parentState: "done",
    });
  });

  it("requires acceptance when the answers carry no comments", () => {
    expect(decided(answers())).toMatchObject({
      verdict: "acceptance_required",
      parentState: null,
    });
  });

  it("requires follow-ups settled after an ACCEPT-WITH-FOLLOWUPS", () => {
    expect(
      decided(
        answers([verdictComment("ACCEPT-WITH-FOLLOWUPS", 1, { key: "ENG-1" })]),
      ),
    ).toMatchObject({ verdict: "followups_required", parentState: null });
  });

  it("fails closed on null or malformed comments", () => {
    for (const comments of [null, "x", [{ body: 1 }]])
      expect(decided(answers(comments))).toMatchObject({
        verdict: "acceptance_required",
        parentState: null,
      });
  });

  it("takes an acceptance in a ReconcileInput", () => {
    const input = {
      parentLabels: [],
      children: [{ state: { name: "Done", type: "completed" } }],
    };
    expect(decided({ ...input, acceptance: fact("ACCEPT") }).verdict).toBe(
      "set_status",
    );
    expect(
      decided({ ...input, acceptance: fact("REJECT", true) }).verdict,
    ).toBe("acceptance_required");
    expect(decided(input).verdict).toBe("acceptance_required");
  });

  it.each([
    ["the epic label", { labels: ["epic"] }],
    ["the epic label in another case", { labels: ["Epic"] }],
    ["the epic label as an object", { labels: [{ name: "epic" }] }],
  ])(
    "holds a parent that does not say it is an epic to its %s",
    (_n, parent) => {
      const input = answers();
      expect(
        decided({ ...input, parent: { ...input.parent, ...parent } }),
      ).toMatchObject({ verdict: "acceptance_required", parentState: null });
    },
  );

  it("tells a type-marked epic from its native type, and holds a parent whose type was not read", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-reconcile-epic-type-"));
    try {
      const overlay = join(dir, "jig.yaml");
      const tracker = (lines: string) =>
        writeFileSync(
          overlay,
          `issue_tracker:\n${lines}  team: ENG\n  labels:\n    epic_types: [Epic]\n`,
        );
      tracker(
        "  adapter: jira\n  jira:\n    site: https://example.atlassian.net\n",
      );
      const input = answers();
      const verdictFor = (nativeType: unknown) =>
        decided(
          { ...input, parent: { ...input.parent, labels: [], nativeType } },
          overlay,
        ).verdict;
      expect(verdictFor("Epic")).toBe("acceptance_required");
      expect(verdictFor(null)).toBe("acceptance_required");
      expect(verdictFor({ name: "Epic" })).toBe("acceptance_required");
      expect(verdictFor("Story")).toBe("set_status");
      // Linear has no issue types, so the label alone tells.
      tracker("  adapter: linear\n");
      expect(verdictFor(null)).toBe("set_status");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rolls up an ordinary parent that does not say whether it is an epic", () => {
    const input = answers();
    expect(
      decided({ ...input, parent: { ...input.parent, labels: ["feature"] } }),
    ).toMatchObject({ verdict: "set_status", parentState: "done" });
  });

  it("refuses an acceptance of the wrong shape", () => {
    const r = run({
      parentLabels: [],
      children: [],
      acceptance: { verdict: "MAYBE", waived: false },
    });
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      1,
    );
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("not a valid ReconcileInput");
  });
});
