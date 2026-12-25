/**
 * The transparent follow-up after a held reply (`lib/bot-confirmation.ts`):
 * a listed review bot's confirmation, or its chat acknowledgement carrying
 * no outcome token and no finding, is transparent; anything else is a newer
 * comment the guard refuses and the round triages.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { parseReviewConfig } from "../../../plugin/shared/consumer.ts";
import {
  botMarkers,
  CODERABBIT_CHAT_MARKER,
  CODERABBIT_CONFIRMATION_MARKER,
  isTransparentFollowUp,
} from "../../../packages/harness/src/shared/drive/bot-confirmation.ts";
import { qualifyingOutcome } from "../../../packages/harness/src/shared/drive/outcome.ts";
import {
  BUILTIN_FORMATS,
  jigFormats,
} from "../../../plugin/shared/drive/severity-formats.ts";

const listed = botMarkers(["coderabbitai[bot]", "example-review[bot]"]);

function transparent(
  authorLogin: string | null,
  body: string,
  bots = listed,
): boolean {
  return isTransparentFollowUp(
    { authorLogin, body },
    qualifyingOutcome,
    bots,
    BUILTIN_FORMATS,
  );
}

/**
 * `example-review`'s chat replies read through the default configuration
 * resolver, in a subprocess given an overlay that lists the bot with a chat
 * marker, `reviewerApp` as `review.reviewer_app`, and with `declared` a
 * `review.severity_formats` entry giving the bot Jig's format.
 * The replies: a finding in a shape no format of the bot's reads, one in
 * Jig's shape, and a plain acknowledgement.
 */
function readsThroughConfig(
  reviewerApp: string | null,
  declared = false,
): boolean[] {
  return readsOverlay(
    [
      "review:",
      ...(reviewerApp === null ? [] : [`  reviewer_app: "${reviewerApp}"`]),
      "  bots:",
      '    - login: "example-review[bot]"',
      '      chat_marker: "<!-- example-chat -->"',
      ...(declared
        ? [
            "  severity_formats:",
            '    - login: "example-review[bot]"',
            "      shape: bold-token",
            "      severities: { blocker: blocker, high: high, medium: medium, low: low }",
          ]
        : []),
    ].join("\n"),
    [
      `import { isTransparentFollowUp } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/bot-confirmation.ts"))};`,
      `import { qualifyingOutcome } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/outcome.ts"))};`,
      "const reads = [",
      '  "<!-- example-chat -->\\n[P1] The authorization guard is still missing",',
      '  "<!-- example-chat -->\\n🟠 **high** · 🏷️ category: correctness",',
      '  "<!-- example-chat -->\\nNoted.",',
      '].map((body) => isTransparentFollowUp({ authorLogin: "example-review", body }, qualifyingOutcome));',
      "console.log(JSON.stringify(reads));",
    ].join("\n"),
  );
}

function readsOverlay(config: string, script: string): boolean[] {
  const dir = mkdtempSync(join(tmpdir(), "bot-transparency-"));
  try {
    const overlay = join(dir, "overlay.yaml");
    writeFileSync(overlay, config);
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !k.startsWith("DRIVE_PR_") && !k.startsWith("JIG__"),
      ),
    );
    const result = spawnSync("bun", ["-e", script], {
      cwd: dir,
      env: { ...env, JIG_OVERLAY: overlay, JIG_USER_LAYER: "off" },
      encoding: "utf8",
    });
    expectSpawnExit(
      { exitCode: result.status, stdout: result.stdout, stderr: result.stderr },
      0,
    );
    return JSON.parse(result.stdout.trim()) as boolean[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ACKNOWLEDGEMENT = [
  CODERABBIT_CHAT_MARKER,
  "`@example-author` Thanks for the update: the fix is noted and nothing further is requested on this thread.",
  "",
  "> **accepted** — fixed the missing guard; not yet pushed.",
].join("\n");

describe("a transparent follow-up", () => {
  test.each([
    ["", true],
    ['  bots: ["example-review[bot]"]', false],
    ["  bots: []", false],
  ])(
    "uses the effective bot list for chat acknowledgements (%s)",
    (bots, expected) => {
      const script = [
        `import { isTransparentFollowUp } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/bot-confirmation.ts"))};`,
        `import { qualifyingOutcome } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/outcome.ts"))};`,
        `console.log(JSON.stringify([isTransparentFollowUp({ authorLogin: "coderabbitai[bot]", body: ${JSON.stringify(ACKNOWLEDGEMENT)} }, qualifyingOutcome)]));`,
      ].join("\n");
      expect(
        readsOverlay(`review:\n  reviewer_app: coderabbitai\n${bots}`, script),
      ).toEqual([expected]);
    },
  );

  test("does not default an invalid bot declaration", () => {
    const script = [
      `import { isTransparentFollowUp } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/bot-confirmation.ts"))};`,
      `import { qualifyingOutcome } from ${JSON.stringify(join(import.meta.dir, "../../../packages/harness/src/shared/drive/outcome.ts"))};`,
      `console.log(JSON.stringify([isTransparentFollowUp({ authorLogin: "coderabbitai[bot]", body: ${JSON.stringify(ACKNOWLEDGEMENT)} }, qualifyingOutcome)]));`,
    ].join("\n");
    expect(
      readsOverlay(
        "review:\n  reviewer_app: coderabbitai\n  bots: coderabbitai[bot]",
        script,
      ),
    ).toEqual([false]);
  });

  test("a listed bot's chat acknowledgement with no outcome token and no severity line", () => {
    expect(transparent("coderabbitai", ACKNOWLEDGEMENT)).toBe(true);
  });

  test("a two-line acknowledgement", () => {
    expect(
      transparent(
        "coderabbitai",
        `${CODERABBIT_CHAT_MARKER}\nThanks for the update!\nNothing further is required.`,
      ),
    ).toBe(true);
  });

  test("generated chat prose without an acknowledgement is not transparent", () => {
    const body = [
      CODERABBIT_CHAT_MARKER,
      "The fix misses another call site in the same guard.",
    ].join("\n");
    expect(transparent("coderabbitai", body)).toBe(false);
  });

  test.each([
    [
      "a negated acknowledgement",
      "Noted, but it is not true that nothing further is required.",
    ],
    [
      "a quoted acknowledgement",
      "The earlier message said `Thanks, nothing further is required.`",
    ],
    [
      "an acknowledgement followed by feedback",
      "Thanks, nothing further is required. The guard still permits unauthorized requests.",
    ],
    [
      "a mixed acknowledgement and finding clause",
      "Thanks, nothing further is required, but the guard still permits unauthorized requests.",
    ],
    [
      "visible feedback between two comments",
      "<!-- status --> The guard still accepts invalid input.\u2028<!-- end -->",
    ],
    [
      "a callout reporting a remaining defect",
      "Thanks, nothing further is required.\n> [!WARNING]\n> The guard still accepts invalid input.",
    ],
    ["a negation inside a code span", "Nothing further is `not` required."],
    [
      "feedback between two comments that each hold a backtick",
      "Nothing further is required.\n<!-- ` --> The guard still accepts invalid input. <!-- ` -->",
    ],
    [
      "an ordinary quoted defect report",
      "Thanks, nothing further is required.\n> The guard still accepts invalid input.",
    ],
    ["a quoted acknowledgement line", "> Nothing further is required."],
    [
      "a quoted acknowledgement beside a real one",
      "> Nothing further is required.\nThanks, nothing further is required.",
    ],
    [
      "a code-formatted defect report line",
      "Thanks, nothing further is required.\n`The guard still accepts invalid input.`",
    ],
    [
      "feedback before a closing acknowledgement",
      "Thanks. The guard still permits unauthorized requests. Nothing further is required.",
    ],
  ])("does not accept %s", (_name, prose) => {
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${prose}`),
    ).toBe(false);
  });

  test.each([
    [
      "a pending-push acknowledgement",
      "@example-author Thanks for the update! Since the fix hasn't been pushed yet, I'll verify it once the changes land.",
    ],
    [
      "a verification deferred to the next push",
      "`@example-author` Understood — I'll re-check this on the next push.",
    ],
    [
      "an unpushed fix noted, with a curly apostrophe",
      "@example-author Noted, the fix is not yet pushed. I’ll take a look once it’s pushed. 🐇",
    ],
    [
      "a fix awaiting the push",
      "Got it, @example-author: the change is awaiting the next push and no further action is needed on this thread.",
    ],
    [
      "a plain mention after the acknowledgement",
      "Thanks, @example-author! Once pushed, I'll confirm the fix.",
    ],
    [
      "a multi-line quoted echo of the held reply",
      "Acknowledged. I'll verify once the fix is pushed.\n\n> **accepted** — fixed the missing guard;\n> not yet pushed.",
    ],
    ["a bare opener alone", "Noted."],
    ["a weaker opener alone", "Makes sense."],
    [
      "a plain-prose continuation of the echoed reply",
      // An echo is identified by its first line alone; its continuation
      // lines carry plain prose in a genuine echo of a multi-line reply,
      // so they are accepted unread, and only a severity line inside one
      // is still caught (the rejection row below).
      "Thanks.\n> **accepted** — fixed\n> but the guard is still broken.",
    ],
  ])("accepts %s", (_name, prose) => {
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${prose}`),
    ).toBe(true);
  });

  // Each opener and each verb of the closed set, as a whole reply: taking
  // one out of the set turns its row red.
  test.each([
    "Acknowledge.",
    "Acknowledged.",
    "Confirm.",
    "Confirmed.",
    "Confirming.",
    "Thank.",
    "Thanks.",
    "Thanks a lot.",
    "Thanks so much.",
    "Thank you.",
    "Thank you very much.",
    "Thank you so much.",
    "Understood.",
    "Got it.",
    "Sounds good.",
    "I'll recheck.",
    "I'll re-check.",
    "I'll reverify.",
    "I'll re-verify.",
    "I'll verify.",
    "I'll check.",
    "I'll confirm.",
    "I'll review.",
    "I'll take a look.",
    "I'll take another look.",
    "I will review.",
  ])("accepts %s alone", (prose) => {
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${prose}`),
    ).toBe(true);
  });

  test.each([
    "Acknowledgement.",
    "Confirms.",
    "Confirmation.",
    "Notes.",
    "Thankful.",
    "Thanks you.",
    "Understand.",
    "Got.",
    "Sound good.",
    "Sounds great.",
    "Make sense.",
    "I review.",
    "I'll approve.",
    "I'll reviewed.",
    "I'll review everything.",
    "Confirmed broken.",
  ])("does not accept the near miss %s", (prose) => {
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${prose}`),
    ).toBe(false);
  });

  test("the acknowledgement prose cap is 400 characters", () => {
    const unit = "Thanks for the update.";
    let short = unit;
    while (short.length + unit.length + 1 <= 400) short += ` ${unit}`;
    expect(short.length).toBeLessThanOrEqual(400);
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${short}`),
    ).toBe(true);
    const long = `${short} ${unit}`;
    expect(long.length).toBeGreaterThan(400);
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${long}`),
    ).toBe(false);
  });

  test.each([
    [
      "a request for more work once pushed",
      "Thanks! Once pushed, please also update the second call site.",
    ],
    [
      "a dispute beside the pending push",
      "Understood, but the fix does not address the root cause.",
    ],
    [
      "a remaining issue after the deferred verification",
      "I'll verify once pushed; the guard still permits unauthorized requests.",
    ],
    [
      "a verification that names a defect to look for",
      "I'll check whether the guard still permits unauthorized requests once pushed.",
    ],
    ["a negated acknowledgement of the fix", "The fix is not acknowledged."],
    [
      "a request joined by and",
      "Thanks and please add a test for the new branch.",
    ],
    ["an echoed commit identifier", "Thanks, the fix in `abc1234` is noted."],
    [
      "a quote block that is not the held reply",
      "Thanks.\n\n> The guard still accepts invalid input.\n> **accepted** — fixed.",
    ],
    [
      "a second quote block after the echo",
      "Thanks.\n\n> **accepted** — fixed.\n\n> The guard still accepts invalid input.",
    ],
    ["a pictograph that says no", "Confirmed ❌"],
    ["a question", "Thanks for the fix? I'll re-check it."],
    [
      "a severity line in the echo's continuation",
      "Thanks.\n> **accepted** — fixed\n> _⚠️ Potential issue_ | _🟠 Major_ | _⚡ Quick win_",
    ],
    [
      "an alert nested in the echo",
      "Thanks.\n\n> **accepted** — fixed.\n> > [!WARNING]\n> > The guard is broken.",
    ],
    [
      "a nested quote in the echo",
      "Thanks.\n\n> **accepted** — fixed.\n> > The guard is broken.",
    ],
    [
      "a mention hiding a backtick that would mask a defect",
      "Thanks. `@example-author The guard still accepts invalid input.`",
    ],
  ])("does not accept %s", (_name, prose) => {
    expect(
      transparent("coderabbitai", `${CODERABBIT_CHAT_MARKER}\n${prose}`),
    ).toBe(false);
  });

  test("a literal mention of the confirmation marker in a code span is not a confirmation", () => {
    expect(
      transparent(
        "coderabbitai",
        `The marker \`${CODERABBIT_CONFIRMATION_MARKER}\` appears here, but the finding is still open.`,
      ),
    ).toBe(false);
  });

  test("a marker inside a double-backtick span or a fenced block is not a confirmation", () => {
    const m = CODERABBIT_CONFIRMATION_MARKER;
    for (const body of [
      `Literal: \`\`${m}\`\` and the finding is still open.`,
      `~~~\n${m}\n~~~\nThe finding is still open.`,
      `\`\`\`\n${m}\n\`\`\`\nThe finding is still open.`,
    ])
      expect(transparent("coderabbitai", body)).toBe(false);
    expect(transparent("coderabbitai", `${m}\nDone.`)).toBe(true);
  });

  test("an indented code line holding comment syntax stays visible beside an acknowledgement", () => {
    const body = `${CODERABBIT_CHAT_MARKER}\nNothing further is required.\n\n    <!-- hidden? -->`;
    expect(transparent("coderabbitai", body)).toBe(false);
  });

  test("code spans removed from a body never join the text around them into the confirmation marker", () => {
    const m = CODERABBIT_CONFIRMATION_MARKER;
    const cut = Math.floor(m.length / 2);
    expect(
      transparent(
        "coderabbitai",
        `${m.slice(0, cut)}\`x\`${m.slice(cut)}\nThe guard still permits unauthorized requests.`,
      ),
    ).toBe(false);
  });

  test("a removed code span never completes a multiline confirmation marker", () => {
    const bots = botMarkers([
      {
        login: "example-review[bot]",
        confirmation_marker: "<!-- confirmed\n-->",
      },
    ]);
    expect(
      isTransparentFollowUp(
        {
          authorLogin: "example-review",
          body: "<!-- confirmed`x`-->\nThe guard still permits unauthorized requests.",
        },
        qualifyingOutcome,
        bots,
      ),
    ).toBe(false);
  });

  test("a marker nested inside a longer HTML comment is not a confirmation", () => {
    const m = CODERABBIT_CONFIRMATION_MARKER;
    expect(
      transparent(
        "coderabbitai",
        `<!-- \`${m}\` -->\nThe guard is still missing.`,
      ),
    ).toBe(false);
    expect(
      transparent("coderabbitai", `<!-- ${m} -->\nThe guard is still missing.`),
    ).toBe(false);
  });

  test("a comment removed from a body never joins the text around it into a marker", () => {
    const bots = botMarkers([
      { login: "example-review[bot]", confirmation_marker: "confirmed\ndone" },
    ]);
    const t = (body: string) =>
      isTransparentFollowUp(
        { authorLogin: "example-review", body },
        qualifyingOutcome,
        bots,
      );
    expect(t("confirmed<!-- status -->done\nThe guard is still missing.")).toBe(
      false,
    );
    expect(t("confirmed\ndone")).toBe(true);
  });

  test("a composite marker of a comment and text is recognised in place", () => {
    const bots = botMarkers([
      {
        login: "example-review[bot]",
        confirmation_marker: "<!-- confirmed -->Done",
      },
    ]);
    const t = (body: string) =>
      isTransparentFollowUp(
        { authorLogin: "example-review", body },
        qualifyingOutcome,
        bots,
      );
    expect(t("<!-- confirmed -->Done")).toBe(true);
    expect(t("<!-- confirmed -->Other")).toBe(false);
    expect(t("<!-- x <!-- confirmed -->Done")).toBe(false);
  });

  test("the login matches without regard to case or a [bot] suffix", () => {
    expect(transparent("CodeRabbitAI[bot]", ACKNOWLEDGEMENT)).toBe(true);
  });

  test("a listed bot's confirmation", () => {
    expect(
      transparent(
        "coderabbitai",
        `${CODERABBIT_CONFIRMATION_MARKER}\nConfirmed: synchronized as addressed.`,
      ),
    ).toBe(true);
  });

  test("a bot's own markers from its review.bots entry, with a severity format for it", () => {
    const bots = botMarkers([
      { login: "example-review[bot]", chat_marker: "<!-- example-chat -->" },
    ]);
    expect(
      isTransparentFollowUp(
        {
          authorLogin: "example-review",
          body: "<!-- example-chat -->\nNoted.",
        },
        qualifyingOutcome,
        bots,
        [...BUILTIN_FORMATS, ...jigFormats(["example-review[bot]"])],
      ),
    ).toBe(true);
  });

  test("a measured confirmation marker applies though review.bots leaves the bot out", () => {
    const confirmation = `${CODERABBIT_CONFIRMATION_MARKER}\nConfirmed.`;
    expect(
      transparent("coderabbitai", confirmation, botMarkers(undefined)),
    ).toBe(true);
    expect(
      transparent(
        "coderabbitai",
        confirmation,
        botMarkers(["example-review[bot]"]),
      ),
    ).toBe(true);
  });
});

describe("a newer comment, never transparent", () => {
  test("a finding inside an acknowledgement", () => {
    const body = [
      CODERABBIT_CHAT_MARKER,
      "Thanks for the update. One more thing on this line:",
      "",
      "_⚠️ Potential issue_ | _🟠 Major_ | _⚡ Quick win_",
      "",
      "The guard still reads the unvalidated value.",
    ].join("\n");
    expect(transparent("coderabbitai", body)).toBe(false);
  });

  test("a finding in the icon-fields shape inside an acknowledgement", () => {
    const body = `${CODERABBIT_CHAT_MARKER}\nNoted.\n\n**<picture><img alt="Major" src="x"></picture> Major** · **Correctness**\n\nStill wrong.`;
    expect(transparent("coderabbitai", body)).toBe(false);
  });

  test("a chat reply from a listed bot no severity format reads", () => {
    const bots = botMarkers([
      { login: "example-review[bot]", chat_marker: "<!-- example-chat -->" },
    ]);
    for (const body of [
      "<!-- example-chat -->\n🟠 **high** — the guard still permits unauthorized requests",
      "<!-- example-chat -->\nNoted.",
    ]) {
      expect(transparent("example-review", body, bots)).toBe(false);
    }
  });

  test("a chat reply from a listed bot whose only format is Jig's, assumed", () => {
    expect(readsThroughConfig(null)).toEqual([false, false, false]);
    // Naming the bot as review.reviewer_app does not make the format its own.
    expect(readsThroughConfig("example-review[bot]")).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("a declared format makes the bot's chat acknowledgement transparent", () => {
    expect(readsThroughConfig("example-review[bot]", true)).toEqual([
      true,
      false,
      true,
    ]);
  });

  test("an acknowledgement from an author review.bots does not list", () => {
    const bots = botMarkers(["example-review[bot]"]);
    expect(transparent("coderabbitai", ACKNOWLEDGEMENT, bots)).toBe(false);
  });

  test("an acknowledgement when review.bots is not set", () => {
    expect(
      transparent("coderabbitai", ACKNOWLEDGEMENT, botMarkers(undefined)),
    ).toBe(false);
  });

  test("a person's comment carrying the marker", () => {
    expect(transparent("example-author", ACKNOWLEDGEMENT)).toBe(false);
  });

  test("a listed bot's body with neither marker", () => {
    expect(
      transparent("coderabbitai", "Thanks, nothing further requested."),
    ).toBe(false);
  });

  test("an acknowledgement opening a line with an outcome token", () => {
    expect(
      transparent(
        "coderabbitai",
        `${CODERABBIT_CHAT_MARKER}\n**rejected** — the guard is still missing.`,
      ),
    ).toBe(false);
  });

  test("a deleted account", () => {
    expect(transparent(null, ACKNOWLEDGEMENT)).toBe(false);
  });

  test("a finding from a bot whose entry declares an empty or wrong-typed marker", () => {
    const finding = "_⚠️ Potential issue_ | _🟠 Major_\n\nStill wrong.";
    for (const marker of ["", "  ", 7])
      for (const field of ["confirmation_marker", "chat_marker"]) {
        const bots = botMarkers([
          { login: "example-review[bot]", [field]: marker } as never,
        ]);
        expect(transparent("example-review", finding, bots)).toBe(false);
        expect(transparent("example-review", "Noted.", bots)).toBe(false);
      }
  });
});

describe("review.bots entries", () => {
  test("accept a login or a mapping with markers", () => {
    expect(
      parseReviewConfig({
        bots: [
          "example-review[bot]",
          {
            login: "coderabbitai[bot]",
            confirmation_marker: "<!-- c -->",
            chat_marker: "<!-- d -->",
          },
        ],
      }).bots,
    ).toHaveLength(2);
  });

  test("refuse a mapping with an unknown key or an empty marker", () => {
    expect(() =>
      parseReviewConfig({ bots: [{ login: "a", override: true }] }),
    ).toThrow(/review.bots/);
    expect(() =>
      parseReviewConfig({ bots: [{ login: "a", chat_marker: " " }] }),
    ).toThrow(/review.bots/);
  });
});
