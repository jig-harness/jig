/**
 * A ruling on a severe summary finding outlives what Jig itself writes in the
 * conversation (its ledger above all, which every ruling rewrites), and does
 * not outlive a person's word: the drive's own `rule` and then the answer,
 * against the ledger's fake forge.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { commitPolicyBase } from "../../../lib/test-helpers/policy-base.ts";
import { isPersonsWord } from "../../../packages/harness/src/skills/drive-pr/lib/program-comments.ts";
import { CLAIM_TEXT } from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger-claims.ts";
import { stateDirIdentityToken } from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import {
  driverEnv,
  fakeForge,
  runScript,
} from "../../../plugin/shared/__tests__/ledger-forge-fixtures.ts";
import { stickyBody } from "./drive-pr-sticky-fixture.ts";
import { scopedStateDir } from "./scoped-state-dir.ts";
import { ago, ruling } from "./severe-decline-fixture.ts";

const A = "aaaaaaaaaaaaaaa1";
const B = "bbbbbbbbbbbbbbb2";
const OVERLAY = "review:\n  reviewer_app: example-review\n";

const entry = (fingerprint: string, severity: string) => ({
  fingerprint,
  path: `src/${fingerprint}.ts`,
  line: 4,
  severity,
  dimension: "correctness",
  category: "correctness",
  comment: `finding ${fingerprint}`,
  blocking: true,
});

interface Comment {
  id: number;
  node_id?: string;
  body: string;
  user: { login: string; type: string };
  author_association: string;
  created_at: string;
  updated_at: string;
  editor?: string;
  reactions?: object;
}

const comment = (id: number, body: string, over: Partial<Comment> = {}) => ({
  id,
  body,
  user: { login: "drive-bot", type: "User" },
  author_association: "MEMBER",
  created_at: ago(90),
  updated_at: ago(90),
  ...over,
});

/** Pull request 999 with two findings in its summary, and a drive that keeps a ledger. */
function drive(extra: Comment[] = [], severity = "high", over = {}) {
  const sticky = comment(
    5,
    stickyBody({
      entries: [entry(A, severity), entry(B, severity)],
      backlog: true,
    }),
    {
      node_id: "IC_5",
      user: { login: "example-review[bot]", type: "Bot" },
      ...over,
    },
  );
  const f = fakeForge([sticky, ...extra], { login: "drive-bot" });
  const stateDir = scopedStateDir(f.stateDir, f.repo);
  const overlay = join(f.dir, "jig.yaml");
  writeFileSync(overlay, OVERLAY);
  const env = {
    DRIVE_PR_TARGET: "999",
    DRIVE_PR_SESSION: String(process.pid),
    JIG_OVERLAY: overlay,
    ...commitPolicyBase(f.repo, OVERLAY),
    JIG__dispatch__person: "maintainer",
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_STATE_DIR_IDENTITY: stateDirIdentityToken(stateDir),
    DRIVE_PR_LEDGER_DRIVER: driverEnv("clone-b"),
  };
  const run = (script: string, args: string[], stdin = "") =>
    runScript(f, script, args, env, stdin);
  const path = join(f.dir, "comments.json");
  return {
    dir: f.dir,
    path,
    handoff: () => run("drive-state.ts", ["handoff", "999"]),
    rule: (key: string, contextAt: string) =>
      run(
        "drive-state.ts",
        ["rule", "999"],
        JSON.stringify(ruling(key, { contextAt })),
      ),
    answer: (key: string) =>
      run(
        "answer-summary-finding.ts",
        ["--fingerprint", key, "--outcome", "rejected", "999"],
        "the caller checks it first",
      ),
    comments: () => JSON.parse(readFileSync(path, "utf8")) as Comment[],
    answered: () =>
      f.comments().filter((c) => c.body.includes("drive-pr-addressed")).length,
    ledger: () =>
      f.comments().find((c) => c.body.startsWith("<!-- drive-pr-ledger -->")),
    close: f.close,
  };
}

describe("a ruling on a severe summary finding", () => {
  for (const author of ["drive-bot", "colleague"])
    it(`stands although it rewrites the ledger that ${author} posted`, async () => {
      const d = drive();
      expectSpawnExit(await d.handoff(), 0);
      writeFileSync(
        d.path,
        JSON.stringify(
          d.comments().map((c) => ({
            ...c,
            user: c.id === 5 ? c.user : { login: author, type: "User" },
          })),
        ),
      );
      const before = d.ledger()?.body;
      expect(before).toBeDefined();
      expectSpawnExit(await d.rule(A, ago(1)), 0);
      expect(d.ledger()?.body).not.toBe(before);
      // The forge dates that write after the context the arbiter weighed.
      writeFileSync(
        d.path,
        JSON.stringify(
          d
            .comments()
            .map((c) => (c.id === 5 ? c : { ...c, updated_at: ago(0) })),
        ),
      );
      expectSpawnExit(await d.answer(A), 0);
      expect(d.answered()).toBe(1);
      d.close();
    });

  it("stands for the second of two findings ruled together", async () => {
    const d = drive();
    const context = ago(1);
    for (const key of [A, B]) expectSpawnExit(await d.rule(key, context), 0);
    for (const key of [A, B]) {
      expectSpawnExit(await d.answer(key), 0);
      // Read once: two readings can lie on two sides of a second, an edit.
      const posted = ago(0);
      writeFileSync(
        d.path,
        JSON.stringify(
          d.comments().map((c) =>
            c.id === 5
              ? c
              : {
                  ...c,
                  user: { ...c.user, type: "User" },
                  created_at: posted,
                  updated_at: posted,
                },
          ),
        ),
      );
    }
    expect(d.answered()).toBe(2);
    d.close();
  });

  it("stands when somebody reacts to the summary before the write", async () => {
    const d = drive([comment(6, "Thanks for the review.")]);
    expectSpawnExit(await d.rule(A, ago(1)), 0);
    rmSync(join(d.dir, "list-count"), { force: true });
    writeFileSync(
      join(d.dir, "write-on-list"),
      JSON.stringify({
        n: 2,
        path: d.path,
        text: JSON.stringify(
          d.comments().map((c) => ({ ...c, reactions: { "+1": 1 } })),
        ),
      }),
    );
    expectSpawnExit(await d.answer(A), 0);
    expect(d.comments()[0]?.reactions).toBeDefined();
    expect(d.answered()).toBe(1);
    d.close();
  });

  for (const [what, body] of [
    ["plain", "Wait, look at this again."],
    [
      "one that quotes a marker",
      "You answered\n<!-- drive-pr-addressed: x -->\nbut I disagree.",
    ],
    [
      "one that opens with the ledger's marker",
      "<!-- drive-pr-ledger -->\nNo, it is a real hole.",
    ],
    [
      "one that opens with a claim's marker",
      "<!-- drive-pr-takeover-claim -->\nNo, it is a real hole.",
    ],
    [
      "an answer of Jig's edited later",
      `**rejected** — by design\n\nNo, it is a real hole.\n<!-- drive-pr-addressed: ${A} -->`,
    ],
    [
      "an answer of Jig's they wrote on below",
      `**rejected** — by design\n<!-- drive-pr-addressed: ${A} -->\nNo, it is a real hole.`,
    ],
  ] as const)
    it(`falls to a newer comment under the signed-in login: ${what}`, async () => {
      const d = drive([comment(6, body, { updated_at: ago(0) })]);
      expectSpawnExit(await d.rule(B, ago(1)), 0);
      expectSpawnExit(await d.answer(B), 7);
      expect(d.answered()).toBe(body.includes("drive-pr-addressed") ? 1 : 0);
      d.close();
    });

  it("is asked for when another login edited the summary down to medium", async () => {
    const edited = drive([], "medium", { editor: "drive-bot" });
    expectSpawnExit(await edited.answer(A), 7);
    expect(edited.answered()).toBe(0);
    edited.close();
    const own = drive([], "medium", { editor: "example-review[bot]" });
    expectSpawnExit(await own.answer(A), 0);
    own.close();
  });
});

describe("whose word a comment of the conversation is", () => {
  const head = "a".repeat(40);
  const written = {
    "a takeover claim": `<!-- drive-pr-takeover-claim -->\n<!-- drive-pr-takeover-claim-data\n{}\n-->\n\n${CLAIM_TEXT}\n`,
    "a follow-up marker":
      "<!-- jig-dispatch-followup -->\njig dispatch follow-up · run: manual · outcome: running",
    "a ready comment": `**Safe to merge from the driver's perspective.**\n\nDone.\n\n<!-- drive-pr-merge-ready: ${head} -->`,
    "a summary answer": `**accepted** — done\n<!-- drive-pr-addressed: x@${head}#2 --> <!-- drive-pr-summary-answer-verified -->`,
  };
  const by = (login: string, body: string) =>
    isPersonsWord({ body, user: { login, type: "User" } }, "Drive-Bot");

  for (const [what, body] of Object.entries(written))
    it(`${what} is Jig's under the signed-in login only, and not when quoted`, () => {
      expect(by("drive-bot", body)).toBe(false);
      expect(by("lead", body)).toBe(true);
      expect(by("drive-bot", `Look at this:\n${body}\nIs it right?`)).toBe(
        true,
      );
      expect(isPersonsWord({ body, user: { login: "drive-bot" } }, null)).toBe(
        true,
      );
    });

  it("a ledger is Jig's under every login, a bot's comment nobody's, a deleted account's a person's", () => {
    const ledger = `<!-- drive-pr-ledger -->\n**Drive ledger** · v5\n\n<!-- drive-pr-ledger-data\n{}\n-->\n`;
    expect(by("lead", `${ledger}\nNo, it is a real hole.`)).toBe(true);
    expect(by("lead", "<!-- drive-pr-ledger -->\nNo, it is a real hole.")).toBe(
      true,
    );
    expect(
      by(
        "drive-bot",
        `${written["a follow-up marker"]}<br>No, it is a real hole.`,
      ),
    ).toBe(true);
    expect(
      by(
        "drive-bot",
        "<!-- jig-dispatch-followup -->\njig dispatch follow-up · No, it is a real hole.",
      ),
    ).toBe(true);
    for (const claim of ["a takeover claim", "a follow-up marker"] as const)
      expect(
        by("drive-bot", `${written[claim]}\n<!-- No, it is a real hole. -->`),
      ).toBe(true);
    for (const end of ["-->", "--!>"])
      expect(
        by(
          "drive-bot",
          written["a takeover claim"].replace(
            "{}",
            `{} ${end} No, it is a real hole. <!--`,
          ),
        ),
      ).toBe(true);
    const split = written["a takeover claim"].replace(
      "\n<!-- drive-pr-takeover-claim-data\n{}",
      "\n<!\r-- drive-pr-takeover-claim-data\nNo, it is a real hole.",
    );
    expect(split).toContain("real hole");
    expect(by("drive-bot", split)).toBe(true);
    for (const body of Object.values(written))
      expect(by("drive-bot", body.replaceAll("\n", "\r\n"))).toBe(false);
    expect(
      by("drive-bot", `${written["a summary answer"]}\nNo, it is a real hole.`),
    ).toBe(true);
    for (const opener of ["drive-pr-takeover-claim", "jig-dispatch-followup"])
      expect(
        by("drive-bot", `<!-- ${opener} -->\nNo, it is a real hole.`),
      ).toBe(true);
    expect(by("lead", ledger)).toBe(false);
    expect(by("lead", `See ${ledger}`)).toBe(true);
    expect(
      isPersonsWord(
        { body: "Hello", user: { login: "x[bot]", type: "Bot" } },
        null,
      ),
    ).toBe(false);
    expect(isPersonsWord({ body: "Hello", user: null }, "drive-bot")).toBe(
      true,
    );
  });
});
