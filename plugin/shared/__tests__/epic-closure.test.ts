import { describe, expect, it } from "bun:test";
import {
  childWatermark,
  encodeEpicAcceptClaim,
  encodeEpicAcceptanceMeta,
  encodeEpicAcceptRequest,
  epicDescHash,
  hasEpicWaiver,
  newestEpicAcceptance,
  newestEpicVerdict,
  readEpicAcceptClaim,
  readEpicAcceptRequest,
  type EpicAcceptanceMetaPayload,
  type WatermarkChildInput,
} from "../../../packages/harness/src/shared/epic-closure.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const HOST_DIGEST = `sha256:${"c".repeat(64)}`;
const WRITER = { login: "maintainer", host: HOST_DIGEST };

function sampleMeta(
  overrides: Partial<EpicAcceptanceMetaPayload> = {},
): EpicAcceptanceMetaPayload {
  return {
    verdict: "ACCEPT",
    epicDescHash: DIGEST_A,
    baseHead: "0123456789abcdef",
    childWatermark: DIGEST_B,
    children: {
      completed: ["#43", "#44"],
      abandoned: [],
      open: [],
      personTails: [],
      ordinaryTails: [],
    },
    statusEntries: {
      plan: {
        path: "design/plan.md",
        heading: "61. Epic delivery",
        present: false,
      },
      roadmap: {
        path: "ROADMAP.md",
        heading: "61. Epic delivery",
        present: false,
      },
    },
    manualOps: false,
    ...overrides,
  };
}

function acceptanceBody(
  verdict: "ACCEPT" | "ACCEPT-WITH-FOLLOWUPS" | "REJECT" = "ACCEPT",
  metaOverrides: Partial<EpicAcceptanceMetaPayload> = {},
  envelopeOverrides: { key?: string; at?: string } = {},
): string {
  const meta = encodeEpicAcceptanceMeta(
    {
      key: envelopeOverrides.key ?? "#42",
      writer: WRITER,
      at: envelopeOverrides.at ?? "2026-12-13T00:00:00.000Z",
    },
    sampleMeta({ verdict, ...metaOverrides }),
  );
  return `Acceptance report.\n\n${meta}\n<!-- epic-acceptance-verdict: ${verdict} -->`;
}

describe("hasEpicWaiver", () => {
  it("recognizes a trusted waiver that records the person's reply", () => {
    const marker = "<!-- jig:epic-waiver -->";
    const body = `Epic closure accepted in <https://example.com/issues/1#reply>.\n\n${marker}`;
    expect(hasEpicWaiver([{ body, trusted: true }])).toBe(true);
    expect(hasEpicWaiver([{ body, trusted: false }])).toBe(false);
    expect(
      hasEpicWaiver([{ body, trusted: false, unverifiedAuthority: true }]),
    ).toBe(false);
    expect(
      hasEpicWaiver([{ body, trusted: true, unverifiedAuthority: true }]),
    ).toBe(false);
    expect(hasEpicWaiver([{ body: marker, trusted: true }])).toBe(false);
    expect(hasEpicWaiver([{ body: `${body}\nMore text`, trusted: true }])).toBe(
      false,
    );
  });
});

describe("newestEpicVerdict", () => {
  it("preserves legacy last-line verdict reading and uses editedAt ?? createdAt for ordering", () => {
    const comments = [
      {
        body: "First\n<!-- epic-acceptance-verdict: REJECT -->",
        createdAt: "2026-12-01T00:00:00Z",
        editedAt: "2026-12-03T00:00:00Z",
        trusted: true,
      },
      {
        body: "Second\n<!-- epic-acceptance-verdict: ACCEPT -->",
        createdAt: "2026-12-02T00:00:00Z",
        editedAt: null,
        trusted: true,
      },
    ];
    expect(newestEpicVerdict(comments)).toBe("REJECT");
  });

  it("rejects unreadable timestamps and editedAt < createdAt as invalid", () => {
    expect(
      newestEpicVerdict([
        {
          body: "<!-- epic-acceptance-verdict: ACCEPT -->",
          createdAt: "not-a-timestamp",
          trusted: true,
        },
      ]),
    ).toBe("invalid");

    expect(
      newestEpicVerdict([
        {
          body: "<!-- epic-acceptance-verdict: ACCEPT -->",
          createdAt: "2026-12-02T00:00:00Z",
          editedAt: "not-a-timestamp",
          trusted: true,
        },
      ]),
    ).toBe("invalid");

    expect(
      newestEpicVerdict([
        {
          body: "<!-- epic-acceptance-verdict: ACCEPT -->",
          createdAt: "2026-12-02T00:00:00Z",
          editedAt: "2026-12-01T00:00:00Z",
          trusted: true,
        },
      ]),
    ).toBe("invalid");
  });

  it("rejects any tracker-owned editedAt on an epic-acceptance-meta comment, never trusting envelope at", () => {
    const body = acceptanceBody(
      "ACCEPT",
      {},
      { at: "2026-12-15T00:00:00.000Z" },
    );
    expect(
      newestEpicVerdict([
        {
          body,
          createdAt: "2026-12-13T00:00:00.000Z",
          editedAt: "2026-12-13T00:00:01.000Z",
          trusted: true,
        },
      ]),
    ).toBe("invalid");
  });

  it("blocks an older ACCEPT behind an invalid newer verdict (edited REJECT, malformed meta, mismatch, or unverified author)", () => {
    const olderAccept = {
      body: acceptanceBody("ACCEPT"),
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };

    // Edited newer REJECT with epic-acceptance-meta -> invalid, never ACCEPT
    expect(
      newestEpicVerdict([
        olderAccept,
        {
          body: acceptanceBody("REJECT"),
          createdAt: "2026-12-02T00:00:00.000Z",
          editedAt: "2026-12-02T01:00:00.000Z",
          trusted: true,
        },
      ]),
    ).toBe("invalid");

    // Verdict/meta disagreement -> invalid, never ACCEPT
    expect(
      newestEpicVerdict([
        olderAccept,
        {
          body: acceptanceBody("ACCEPT", { verdict: "REJECT" }),
          createdAt: "2026-12-02T00:00:00.000Z",
          editedAt: null,
          trusted: true,
        },
      ]),
    ).toBe("invalid");

    // Malformed epic-acceptance-meta -> invalid, never ACCEPT
    expect(
      newestEpicVerdict([
        olderAccept,
        {
          body: "<!-- jig-epic-acceptance\n{bad json\n-->\n<!-- epic-acceptance-verdict: REJECT -->",
          createdAt: "2026-12-02T00:00:00.000Z",
          editedAt: null,
          trusted: true,
        },
      ]),
    ).toBe("invalid");

    // Unverifiable author (e.g. transient permission-lookup failure) -> invalid, never ACCEPT
    expect(
      newestEpicVerdict([
        olderAccept,
        {
          body: acceptanceBody("REJECT"),
          createdAt: "2026-12-02T00:00:00.000Z",
          editedAt: null,
          trusted: false,
          unverifiedAuthority: true,
        },
      ]),
    ).toBe("invalid");

    expect(
      newestEpicVerdict([
        olderAccept,
        {
          body: "<!-- epic-acceptance-verdict: REJECT -->",
          createdAt: "2026-12-02T00:00:00.000Z",
          editedAt: null,
          trusted: false,
          authorRepositoryWriter: null,
        },
      ]),
    ).toBe("invalid");
  });

  it("skips comments from verified non-writers so they cannot stall an epic", () => {
    const comments = [
      {
        body: acceptanceBody("ACCEPT"),
        createdAt: "2026-12-01T00:00:00.000Z",
        editedAt: null,
        trusted: true,
      },
      {
        body: "<!-- epic-acceptance-verdict: REJECT -->",
        createdAt: "2026-12-05T00:00:00.000Z",
        editedAt: null,
        trusted: false,
      },
    ];
    expect(newestEpicVerdict(comments)).toBe("ACCEPT");
  });

  it("lets a newer valid verdict supersede an earlier invalid verdict with a readable timestamp", () => {
    const comments = [
      {
        body: acceptanceBody("REJECT"),
        createdAt: "2026-12-01T00:00:00.000Z",
        editedAt: "2026-12-01T01:00:00.000Z",
        trusted: true,
      },
      {
        body: acceptanceBody("ACCEPT"),
        createdAt: "2026-12-02T00:00:00.000Z",
        editedAt: null,
        trusted: true,
      },
    ];
    expect(newestEpicVerdict(comments)).toBe("ACCEPT");
  });

  it("keeps the permanent block when an unreadable timestamp orders an invalid verdict last", () => {
    const unreadable = {
      body: acceptanceBody("ACCEPT"),
      createdAt: "not-a-timestamp",
      editedAt: null,
      trusted: true,
    };
    const laterAccept = {
      body: acceptanceBody("ACCEPT"),
      createdAt: "2026-12-02T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };
    expect(newestEpicVerdict([unreadable, laterAccept])).toBe("invalid");
    expect(newestEpicVerdict([laterAccept, unreadable])).toBe("invalid");
    expect(newestEpicAcceptance([unreadable, laterAccept], "#42").status).toBe(
      "invalid",
    );
    expect(newestEpicAcceptance([laterAccept, unreadable], "#42").status).toBe(
      "invalid",
    );
  });

  it("keeps the block when an edited verdict comment loses its last-line marker", () => {
    const olderAccept = {
      body: acceptanceBody("ACCEPT"),
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };
    const at = "2026-12-02T00:00:00.000Z";
    // An edit appended a line after the marker, so the marker is no longer last.
    const appendedLine = {
      body: `${acceptanceBody("REJECT")}\nA line appended after the verdict.`,
      createdAt: at,
      editedAt: "2026-12-02T01:00:00.000Z",
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, appendedLine])).toBe("invalid");
    expect(newestEpicVerdict([appendedLine, olderAccept])).toBe("invalid");
    // An edit removed the verdict line but left the paired metadata envelope.
    const removedMarker = {
      body: encodeEpicAcceptanceMeta(
        { key: "#42", writer: WRITER, at },
        sampleMeta({ verdict: "REJECT" }),
      ),
      createdAt: at,
      editedAt: "2026-12-02T01:00:00.000Z",
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, removedMarker])).toBe("invalid");
    expect(
      newestEpicAcceptance([olderAccept, removedMarker], "#42").status,
    ).toBe("invalid");
    // A later valid verdict with a readable timestamp still supersedes it.
    const laterAccept = {
      ...olderAccept,
      createdAt: "2026-12-03T00:00:00.000Z",
    };
    expect(newestEpicVerdict([removedMarker, laterAccept])).toBe("ACCEPT");
    // A comment with no verdict evidence is not a verdict comment at all.
    expect(
      newestEpicVerdict([
        olderAccept,
        { body: "Just a note.", createdAt: at, editedAt: null, trusted: true },
      ]),
    ).toBe("ACCEPT");
    // An unedited explanatory comment or fenced example containing a standalone
    // marker line or metadata block (not ending in a verdict marker) is not a
    // displaced verdict and must not block an earlier ACCEPT.
    const uneditedExample = {
      body: [
        "To accept or reject, end your comment with:",
        "```",
        "<!-- epic-acceptance-verdict: REJECT -->",
        "```",
        "Let me know when ready.",
      ].join("\n"),
      createdAt: at,
      editedAt: null,
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, uneditedExample])).toBe("ACCEPT");
    expect(
      newestEpicAcceptance([olderAccept, uneditedExample], "#42").status,
    ).toBe("valid");
    const uneditedMetaExample = {
      body: `${encodeEpicAcceptanceMeta(
        { key: "#42", writer: WRITER, at },
        sampleMeta({ verdict: "REJECT" }),
      )}\nExample metadata shown above.`,
      createdAt: at,
      editedAt: null,
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, uneditedMetaExample])).toBe(
      "ACCEPT",
    );
    expect(
      newestEpicAcceptance([olderAccept, uneditedMetaExample], "#42").status,
    ).toBe("valid");
    // An edited comment with an unreadable or inverted editedAt still fails closed.
    expect(
      newestEpicVerdict([
        olderAccept,
        { ...uneditedExample, editedAt: "not-a-timestamp" },
      ]),
    ).toBe("invalid");
    expect(
      newestEpicVerdict([
        olderAccept,
        { ...uneditedExample, editedAt: "2026-12-01T00:00:00.000Z" },
      ]),
    ).toBe("invalid");
  });

  it("detects malformed metadata openings that do not end in a newline instead of falling back to legacy ACCEPT", () => {
    const at = "2026-12-02T00:00:00.000Z";
    for (const body of [
      "<!-- jig-epic-acceptance -->\n<!-- epic-acceptance-verdict: ACCEPT -->",
      '<!-- jig-epic-acceptance {"bad":true} -->\n<!-- epic-acceptance-verdict: ACCEPT -->',
      "<!-- jig-epic-acceptance   \n{}\n-->\n<!-- epic-acceptance-verdict: ACCEPT -->",
      "<!--jig-epic-acceptance-->\n<!-- epic-acceptance-verdict: ACCEPT -->",
    ]) {
      expect(
        newestEpicVerdict([
          { body, createdAt: at, editedAt: null, trusted: true },
        ]),
      ).toBe("invalid");
    }
    // A distinct longer marker name sharing the prefix is not acceptance metadata.
    expect(
      newestEpicVerdict([
        {
          body: "<!-- jig-epic-acceptance-notes -->\n<!-- epic-acceptance-verdict: ACCEPT -->",
          createdAt: at,
          editedAt: null,
          trusted: true,
        },
      ]),
    ).toBe("ACCEPT");
  });

  it("keeps the block when an edit appends a second verdict marker", () => {
    const olderAccept = {
      body: "Older acceptance\n<!-- epic-acceptance-verdict: ACCEPT -->",
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };
    // A legacy REJECT edited to end in an appended ACCEPT marker: the
    // rejection is displaced, so the comment stays invalid.
    const appended = {
      body: [
        "Rejected",
        "<!-- epic-acceptance-verdict: REJECT -->",
        "<!-- epic-acceptance-verdict: ACCEPT -->",
      ].join("\n"),
      createdAt: "2026-12-02T00:00:00.000Z",
      editedAt: "2026-12-02T01:00:00.000Z",
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, appended])).toBe("invalid");
    expect(newestEpicVerdict([appended, olderAccept])).toBe("invalid");
    // An unedited comment quoting a marker still reads its last line.
    expect(newestEpicVerdict([{ ...appended, editedAt: null }])).toBe("ACCEPT");
    // A later valid verdict with a readable timestamp still supersedes it.
    const laterAccept = {
      ...olderAccept,
      createdAt: "2026-12-03T00:00:00.000Z",
    };
    expect(newestEpicVerdict([appended, laterAccept])).toBe("ACCEPT");
  });

  it("keeps the block when an edit removes a verdict's metadata and replaces its marker with ACCEPT", () => {
    const olderAccept = {
      body: "Older acceptance\n<!-- epic-acceptance-verdict: ACCEPT -->",
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };
    // A metadata-backed REJECT edited to drop its envelope and end in a
    // replacement ACCEPT: only an unedited comment can accept without
    // metadata, so it stays invalid rather than reading as a legacy ACCEPT.
    const stripped = {
      body: "Rejected\n<!-- epic-acceptance-verdict: ACCEPT -->",
      createdAt: "2026-12-02T00:00:00.000Z",
      editedAt: "2026-12-02T01:00:00.000Z",
      trusted: true,
    };
    expect(newestEpicVerdict([olderAccept, stripped])).toBe("invalid");
    expect(newestEpicVerdict([stripped, olderAccept])).toBe("invalid");
    // The same body unedited is an ordinary legacy acceptance.
    expect(
      newestEpicVerdict([olderAccept, { ...stripped, editedAt: null }]),
    ).toBe("ACCEPT");
    // An edited legacy rejection still blocks, so no escalation is lost.
    expect(
      newestEpicVerdict([
        olderAccept,
        {
          ...stripped,
          body: "Rejected\n<!-- epic-acceptance-verdict: REJECT -->",
        },
      ]),
    ).toBe("REJECT");
    // A later valid verdict with a readable timestamp still supersedes it.
    const laterAccept = {
      ...olderAccept,
      createdAt: "2026-12-03T00:00:00.000Z",
    };
    expect(newestEpicVerdict([stripped, laterAccept])).toBe("ACCEPT");
  });

  it("breaks equal-timestamp ties in favor of invalid over REJECT over ACCEPT", () => {
    const at = "2026-12-02T00:00:00.000Z";
    const validAccept = {
      body: acceptanceBody("ACCEPT"),
      createdAt: at,
      editedAt: null,
      trusted: true,
    };
    const invalidVerdict = {
      body: acceptanceBody("REJECT"),
      createdAt: at,
      editedAt: null,
      trusted: false,
      unverifiedAuthority: true,
    };
    expect(newestEpicVerdict([validAccept, invalidVerdict])).toBe("invalid");
    expect(newestEpicVerdict([invalidVerdict, validAccept])).toBe("invalid");
  });
});

describe("newestEpicAcceptance", () => {
  it("reads a valid unedited write-verified acceptance verdict and metadata envelope", () => {
    const result = newestEpicAcceptance(
      [
        {
          id: "C1",
          url: "https://github.com/acme/app/issues/42#issuecomment-1",
          body: acceptanceBody("ACCEPT"),
          createdAt: "2026-12-13T00:00:00.000Z",
          editedAt: null,
          trusted: true,
        },
      ],
      "#42",
    );
    expect(result.status).toBe("valid");
    if (result.status !== "valid") return;
    expect(result.verdict).toBe("ACCEPT");
    expect(result.meta.epicDescHash).toBe(DIGEST_A);
    expect(result.meta.childWatermark).toBe(DIGEST_B);
    expect(result.envelope.key).toBe("#42");
    expect(result.envelope.v).toBe(1);
  });

  it("returns none when no verdict comments from writers or unverifiable authors exist", () => {
    expect(
      newestEpicAcceptance([
        {
          body: "Just a comment",
          createdAt: "2026-12-13T00:00:00.000Z",
          trusted: true,
        },
        {
          body: acceptanceBody("REJECT"),
          createdAt: "2026-12-13T01:00:00.000Z",
          trusted: false,
        },
      ]),
    ).toEqual({ status: "none" });
  });

  it("returns invalid for missing meta, edited comment, wrong key, verdict mismatch, or unverified author — never falling back to older ACCEPT", () => {
    const olderAccept = {
      body: acceptanceBody("ACCEPT"),
      createdAt: "2026-12-01T00:00:00.000Z",
      editedAt: null,
      trusted: true,
    };

    // Missing meta on newer verdict comment
    expect(
      newestEpicAcceptance(
        [
          olderAccept,
          {
            body: "Plain verdict\n<!-- epic-acceptance-verdict: REJECT -->",
            createdAt: "2026-12-02T00:00:00.000Z",
            editedAt: null,
            trusted: true,
          },
        ],
        "#42",
      ).status,
    ).toBe("invalid");

    // Tracker-owned editedAt present (even if envelope.at is later)
    expect(
      newestEpicAcceptance(
        [
          olderAccept,
          {
            body: acceptanceBody(
              "REJECT",
              {},
              { at: "2026-12-10T00:00:00.000Z" },
            ),
            createdAt: "2026-12-02T00:00:00.000Z",
            editedAt: "2026-12-02T00:05:00.000Z",
            trusted: true,
          },
        ],
        "#42",
      ).status,
    ).toBe("invalid");

    // Wrong epic key in envelope
    expect(
      newestEpicAcceptance(
        [
          olderAccept,
          {
            body: acceptanceBody("ACCEPT", {}, { key: "#99" }),
            createdAt: "2026-12-02T00:00:00.000Z",
            editedAt: null,
            trusted: true,
          },
        ],
        "#42",
      ).status,
    ).toBe("invalid");

    // Unverifiable author
    expect(
      newestEpicAcceptance(
        [
          olderAccept,
          {
            body: acceptanceBody("ACCEPT"),
            createdAt: "2026-12-02T00:00:00.000Z",
            editedAt: null,
            trusted: false,
            unverifiedAuthority: true,
          },
        ],
        "#42",
      ).status,
    ).toBe("invalid");
  });
});

describe("childWatermark and epicDescHash", () => {
  const closedA: WatermarkChildInput = {
    key: "#43",
    stateType: "completed",
    disposition: "completed",
    terminalAt: "2026-12-12T22:15:00.000Z",
  };
  const closedB: WatermarkChildInput = {
    key: "#44",
    stateType: "canceled",
    disposition: "abandoned",
    terminalAt: "2026-12-12T23:00:00Z",
  };
  const openTail: WatermarkChildInput = {
    key: "#45",
    stateType: "unstarted",
    disposition: "person-check",
    terminalAt: null,
  };

  it("is deterministic across ordering and timestamp formatting, and invariant to updatedAt", () => {
    const first = childWatermark([closedA, closedB, openTail]);
    const reordered = childWatermark([
      openTail,
      { ...closedB, terminalAt: "2026-12-12T23:00:00.000+00:00" },
      closedA,
    ]);
    expect(first.ok).toBe(true);
    expect(reordered.ok).toBe(true);
    if (!first.ok || !reordered.ok) return;
    expect(first.value).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.value).toBe(reordered.value);
  });

  it("changes when a child is added, removed, reopened, re-closed, or changes disposition", () => {
    const base = childWatermark([closedA, closedB]);
    const added = childWatermark([closedA, closedB, openTail]);
    const removed = childWatermark([closedA]);
    const reopened = childWatermark([
      {
        ...closedA,
        stateType: "started",
        disposition: "incomplete",
        terminalAt: null,
      },
      closedB,
    ]);
    const reclosed = childWatermark([
      { ...closedA, terminalAt: "2026-12-13T01:00:00.000Z" },
      closedB,
    ]);
    const changedDisposition = childWatermark([
      closedA,
      closedB,
      { ...openTail, disposition: "extractable-tail" },
    ]);
    for (const r of [
      base,
      added,
      removed,
      reopened,
      reclosed,
      changedDisposition,
    ]) {
      expect(r.ok).toBe(true);
    }
    if (
      !base.ok ||
      !added.ok ||
      !removed.ok ||
      !reopened.ok ||
      !reclosed.ok ||
      !changedDisposition.ok
    )
      return;
    const unique = new Set([
      base.value,
      added.value,
      removed.value,
      reopened.value,
      reclosed.value,
      changedDisposition.value,
    ]);
    expect(unique.size).toBe(6);
  });

  it("fails closed when terminal timestamp capability is unavailable or a terminal child lacks a valid timestamp", () => {
    const unavailable = childWatermark([closedA], {
      terminalTimestampsAvailable: false,
    });
    expect(unavailable.ok).toBe(false);
    if (!unavailable.ok) {
      expect(unavailable.failure.code).toBe("terminal-timestamp-unavailable");
    }

    const missing = childWatermark([{ ...closedA, terminalAt: null }]);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.failure.code).toBe("missing-terminal-timestamp");
    }

    const malformed = childWatermark([
      { ...closedA, terminalAt: "not-a-time" },
    ]);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.failure.code).toBe("invalid-terminal-timestamp");
    }
  });

  it("normalizes line endings and trailing whitespace in epicDescHash", () => {
    const unix = epicDescHash("## Goal\nShip it.\n\n- [x] Done\n");
    const crlfAndSpaces = epicDescHash(
      "## Goal   \r\nShip it.\t\r\n\r\n- [x] Done  \r\n\r\n  ",
    );
    const changed = epicDescHash(
      "## Goal\nShip it with extra scope.\n\n- [x] Done\n",
    );
    expect(unix).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(unix).toBe(crlfAndSpaces);
    expect(unix).not.toBe(changed);
  });
});

describe("epic-accept-claim and epic-accept-request records", () => {
  it("encodes and decodes epic-accept-claim including consumed requestUrl and settlement outcome", () => {
    const body = encodeEpicAcceptClaim(
      { key: "#42", writer: WRITER, at: "2026-12-13T00:00:00.000Z" },
      {
        childWatermark: DIGEST_B,
        epicDescHash: DIGEST_A,
        host: HOST_DIGEST,
        launchId: "launch-1",
        leaseExpiresAt: "2026-12-13T01:00:00.000Z",
        requestUrl: "https://github.com/acme/app/issues/42#issuecomment-99",
        outcome: "ended",
        endedAt: "2026-12-13T00:20:00.000Z",
      },
    );
    const read = readEpicAcceptClaim(body, "#42");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.payload.requestUrl).toBe(
      "https://github.com/acme/app/issues/42#issuecomment-99",
    );
    expect(read.value.payload.outcome).toBe("ended");
  });

  it("encodes and decodes epic-accept-request bound to childWatermark and epicDescHash", () => {
    const body = encodeEpicAcceptRequest(
      { key: "ENG-42", writer: WRITER, at: "2026-12-13T00:00:00.000Z" },
      {
        childWatermark: DIGEST_B,
        epicDescHash: DIGEST_A,
        reason: "External check passed",
      },
    );
    const read = readEpicAcceptRequest(body, "ENG-42");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.payload.childWatermark).toBe(DIGEST_B);
    expect(read.value.payload.epicDescHash).toBe(DIGEST_A);
    expect(read.value.payload.reason).toBe("External check passed");
  });
});
