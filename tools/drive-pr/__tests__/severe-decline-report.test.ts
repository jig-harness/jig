/** What a person reads of the severe declines: the ready comment, the drive ledger and the loop-economy report. */
import { describe, expect, it } from "bun:test";
import { computeGroundsMetrics } from "../../../packages/harness/src/skills/drive-pr/lib/grounds-metrics.ts";
import { renderGroundsMetrics } from "../../../packages/harness/src/skills/drive-pr/lib/grounds-metrics.ts";
import { severeDeclinesSection } from "../../../packages/harness/src/skills/drive-pr/lib/severe-declines-section.ts";
import {
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import type { ArbiterRuling } from "../../../packages/harness/src/skills/drive-pr/lib/state/rulings.ts";
import {
  freshState,
  isUsableState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import type { SevereDecline } from "../../../packages/harness/src/skills/drive-pr/lib/state/severe-decline-model.ts";
import {
  announce,
  CONVERGED,
  OPENER,
  useAnnounceFixture,
} from "./announce-merge-ready-fixture.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { AT, SHA, sample, threadSample } from "./finding-grounds-fixture.ts";
import { readState, writeState } from "./state-rows.ts";

useDrivePrSuite();
useAnnounceFixture();

const decline = (over: Partial<SevereDecline> = {}): SevereDecline => ({
  key: "PRRT_a",
  kind: "thread",
  url: "https://example.invalid/pull/999#discussion_r1",
  severity: "high",
  outcome: "rejected",
  status: "declined",
  ruledBy: "arbiter",
  round: 1,
  attempts: 1,
  attemptsHead: SHA,
  at: AT,
  ...over,
});
const DECLINES = [
  decline(),
  decline({ key: "PRRT_b", outcome: "wont-fix", ruledBy: "session" }),
  decline({
    key: "PRRT_c",
    ruledBy: "person",
    answerUrl: "https://example.invalid/answer",
  }),
  decline({ key: "fp1", kind: "finding", url: "", severity: "unknown" }),
  decline({ key: "PRRT_owed", status: "owed" }),
];

describe("the ready comment's list of severe declines", () => {
  it("names each with its link, answer and ruler, and apart those without a severity", () => {
    const text = severeDeclinesSection(DECLINES);
    const [severe = "", unread = ""] = text.split("Declined findings whose");
    expect(severe).toContain(
      "[the review thread](https://example.invalid/pull/999#discussion_r1) (high): answered `rejected`, ruled by the review arbiter",
    );
    expect(severe).toContain(
      "answered `wont-fix`, ruled by the calling session itself",
    );
    expect(severe).toContain(
      "[decided by a person](https://example.invalid/answer)",
    );
    expect(unread).toContain("`fp1`: answered `rejected`");
    expect(text).not.toContain("PRRT_owed");
  });

  it("is empty without declines, and says when the state could not be read", () => {
    expect(severeDeclinesSection([])).toBe("");
    expect(severeDeclinesSection([decline({ status: "owed" })])).toBe("");
    expect(severeDeclinesSection(null)).toContain("could not be read");
  });

  it("shows an unsafe link as the key, never as markup", () => {
    const url = "https://example.invalid/)[x](https://evil.invalid";
    expect(severeDeclinesSection([decline({ url })])).not.toContain("evil");
  });

  it("adds the declined findings to a standing ready comment exactly once", async () => {
    const original = [
      OPENER,
      "A detail to preserve.",
      `<!-- drive-pr-merge-ready: ${CONVERGED.head} -->`,
    ].join("\n\n");
    const seedState = (stateDir: string) => {
      const state = readState(stateDir, "999") ?? freshState(999);
      writeState(stateDir, "999", { ...state, severeDeclines: DECLINES });
    };
    const first = await announce(CONVERGED, false, {
      existingBody: original,
      seedState,
    });
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.posted).toBe(true);
    const { body } = JSON.parse(first.write);
    expect(body).toContain(severeDeclinesSection(DECLINES));
    expect(body).toContain("A detail to preserve.");
    expect(body.trimEnd()).toEndWith(
      `<!-- drive-pr-merge-ready: ${CONVERGED.head} -->`,
    );
    const second = await announce(CONVERGED, false, {
      existingBody: body,
      seedState,
    });
    expect(second.exitCode, second.stderr).toBe(0);
    expect(second.posted).toBe(false);
  });

  it("reaches the posted comment's text", async () => {
    const run = (declines?: SevereDecline[]) =>
      announce(CONVERGED, false, {
        dryRun: true,
        seedState: (stateDir: string) => {
          const state = readState(stateDir, "999") ?? freshState(999);
          if (declines !== undefined)
            writeState(stateDir, "999", { ...state, severeDeclines: declines });
        },
      });
    const listed = await run(DECLINES);
    expect(listed.stdout).toContain(severeDeclinesSection(DECLINES));
    const bare = await run();
    expect(bare.stdout).not.toContain("Severe findings this drive declined");
  });
});

describe("the severe declines in the drive's records", () => {
  it("travel in the ledger to another clone, with the ruling's ruler", () => {
    const rulings: ArbiterRuling[] = [
      {
        key: "PRRT_a",
        verdict: "rejected",
        humanDecision: false,
        ruledBy: "session",
        passAnswer: "rejected",
        contextAt: AT,
        round: 1,
        at: AT,
      },
    ];
    const state = { ...freshState(999), severeDeclines: DECLINES, rulings };
    const rendered = renderLedger(
      ledgerFromState(state, {
        generation: 1,
        driver: { actor: "a", clone: "c", state: "running", heartbeat: AT },
        narrative: [],
        claims: [],
      } as unknown as Parameters<typeof ledgerFromState>[1]),
    );
    if (!("body" in rendered)) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    if (parsed?.kind !== "ledger") throw new Error(JSON.stringify(parsed));
    const seeded = seedFromLedger(freshState(999), parsed.ledger);
    expect(seeded).toMatchObject({
      state: { severeDeclines: DECLINES, rulings },
    });
  });

  it("read as before when absent, and refuse a malformed list", () => {
    expect(isUsableState(freshState(999), 999)).toBe(true);
    const usable = (severeDeclines: unknown) =>
      isUsableState({ ...freshState(999), severeDeclines }, 999);
    expect(usable(DECLINES)).toBe(true);
    for (const bad of [
      {},
      [null],
      [decline({ severity: "medium" as "high" })],
      [decline({ key: "a\nb" })],
      [decline({ attempts: -1 })],
    ])
      expect(usable(bad)).toBe(false);
  });
});

describe("the loop-economy report on rulings", () => {
  const threads = ["a", "b", "c", "mild"].map((threadId) =>
    threadSample({
      threadId,
      severity: threadId === "mild" ? "medium" : "high",
      body: "x",
    }),
  );
  const made = (key: string, over: Partial<ArbiterRuling>): ArbiterRuling => ({
    key,
    verdict: "rejected",
    humanDecision: false,
    ruledBy: "arbiter",
    round: 1,
    at: AT,
    ...over,
  });

  it("counts the rulings on severe findings and those against the pass", () => {
    const rulings = [
      made("a", { passAnswer: "rejected" }),
      made("b", { verdict: "fix-now", passAnswer: "wont-fix" }),
      made("c", { ruledBy: "session" }),
      made("mild", { verdict: "fix-now", passAnswer: "rejected" }),
    ];
    const m = computeGroundsMetrics(sample({ threads }), { rulings });
    expect(m.rulings).toEqual({
      severe: 3,
      againstPass: 1,
      passNotStated: 1,
      bySession: 1,
    });
    expect(renderGroundsMetrics(m).at(-1)).toContain(
      "3 on severe findings · 1 against the pass",
    );
  });

  it("says nothing where the drive state could not be read", () => {
    const m = computeGroundsMetrics(sample({ threads }));
    expect(m).not.toHaveProperty("rulings");
    expect(renderGroundsMetrics(m).join("\n")).not.toContain("rulings");
  });
});

const thread = "PRRT_delivered";
const summary = "aaaaaaaaaaaaaaa1";
const at = "2026-01-01T00:00:00Z";
const reply = "**rejected** — the caller checks the token first.";

it("decline proof checks pending delivery and names an unreadable attempt in the ready comment", async () => {
  const pending = [
    { key: thread, kind: "thread", url: "https://example.invalid/thread" },
    { key: summary, kind: "finding", url: "https://example.invalid/summary" },
    { key: "PRRT_unreadable", kind: "thread", url: "" },
  ].map((entry) => ({
    ...entry,
    severity: "high",
    outcome: "rejected",
    status: "pending",
    ruledBy: "session",
    round: 1,
    attempts: 1,
    attemptsHead: CONVERGED.head,
    at,
  }));
  const r = await announce(
    {
      ...CONVERGED,
      threads: [
        {
          id: thread,
          isResolved: true,
          bot: true,
          comments: [
            {
              author: "example-review",
              body: "**high** — the token is never checked.",
              bot: true,
              id: 11,
            },
            {
              author: "drive-user",
              body: reply,
              authorAssociation: "OWNER",
              id: 12,
            },
          ],
        },
      ],
      backlogEntries: [
        {
          fingerprint: summary,
          severity: "high",
          path: "src/a.ts",
          line: 4,
          dimension: "correctness",
          category: "correctness",
          comment: "A severe finding",
          blocking: true,
        },
      ],
      durableAddressed: [{ fingerprint: summary, outcome: "rejected" }],
    },
    false,
    {
      dryRun: true,
      seedState: (dir) =>
        writeState(dir, "999", {
          ...(readState(dir, "999") ?? freshState(999)),
          severeDeclines: pending,
        }),
    },
  );
  expect(r.exitCode, r.stderr).toBe(0);
  expect(r.stdout, r.stderr).toContain(
    "[the review thread](https://example.invalid/thread) (high): answered",
  );
  expect(r.stdout, r.stderr).toContain(
    "[the summary finding](https://example.invalid/summary) (high): answered",
  );
  expect(r.stdout, r.stderr).toContain("PRRT_unreadable");
  expect(r.stdout, r.stderr).toContain("could not be confirmed");
});
