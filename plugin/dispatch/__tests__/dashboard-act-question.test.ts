/**
 * The question an act answers, through the act route (`act-question.ts`): a
 * plan and a send name it as the server's own line does, whatever the request
 * claims, the sender is the login the front vouched for, and a send is never
 * reported as acted on.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import { actLogPath, readActs } from "../lib/dashboard-act-log.ts";
import { actRoute } from "../lib/dashboard-acts.ts";
import type { LineNeed } from "../lib/dashboard-contract.ts";
import { writeLine } from "../lib/line-store.ts";
import { buildLine } from "../lib/line.ts";
import { questionRecords } from "../lib/question-record.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { input, NOW, REPO } from "./line-fixtures.ts";

const ORIGIN = "https://host.example.ts.net:8443";
const LOGIN = "me@example.com";
const ADDRESS = `drive@${REPO}#7`;
const DIGEST = "aaaaaaaaaaaa";
const COMMENT = "https://forge.example/acme/app/pull/7#issuecomment-1";

const need: LineNeed = {
  cause: "parked",
  stage: "rearm",
  repo: REPO,
  target: "PR #7",
  pr: 7,
  item: null,
  url: null,
  title: null,
  since: NOW,
  reason: "parked",
  decisions: ["k1", "k2"].map((key) => ({
    key,
    kind: "finding" as const,
    digest: DIGEST,
    parkedAt: NOW,
    lines: [],
    question: null,
    recommendation: null,
    decisionClass: null,
  })),
  notified: null,
  workspaces: [],
};

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "jig-act-question-"));
});
afterEach(() => {
  closeStateDb(root);
  rmSync(root, { recursive: true, force: true });
});

type Value = Record<string, unknown>;

function route() {
  const act = actRoute({
    logins: [LOGIN],
    front: ORIGIN,
    root,
    now: () => parseMs(NOW),
    entry: "/plugin/jig.ts",
    environment: () => ({}),
    run: async (argv) =>
      ok({
        exit: 0,
        stdout: argv.includes("--dry-run") ? "plan" : `  sent       ${COMMENT}`,
        stderr: "",
      }),
  });
  return async (path: string, body: Value): Promise<Value> => {
    const answer = await act(
      new Request(`${ORIGIN}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: ORIGIN,
          "sec-fetch-site": "same-origin",
          "tailscale-user-login": LOGIN,
          "tailscale-app-capabilities": JSON.stringify({
            "jig-harness.dev/cap/dashboard": [{ acts: true }],
          }),
        },
        body: JSON.stringify(body),
      }),
      path,
    );
    expect(answer.body).toMatchObject({ ok: true });
    return (answer.body as unknown as { value: Value }).value;
  };
}

const ANSWER = {
  address: ADDRESS,
  verb: "answer",
  args: ["k1", "--choose", "keep"],
};

describe("the question an act answers", () => {
  it("comes from the server's line, never from the request", async () => {
    const [asked] = questionRecords([need], []);
    const record = asked?.decisions[0]?.questionRecord;
    if (asked === undefined || record === undefined)
      throw new Error("no record");
    writeLine({ ...buildLine(input()), needs: [asked] }, "{}", root);
    const question = {
      id: record.id,
      version: DIGEST,
      receiver: ADDRESS,
    };
    const act = route();
    const forged = { id: "question-forged", version: "bbbbbbbbbbbb" };
    const plan = await act("/act/plan", {
      ...ANSWER,
      question: forged,
      actor: "someone-else",
    });
    expect(plan.question).toEqual(question);

    const sent = await act("/act/send", {
      nonce: plan.nonce,
      digest: plan.digest,
      question: forged,
      actor: "someone-else",
    });
    expect(sent).toMatchObject({
      question,
      sent: {
        actor: LOGIN,
        authenticatedBy: "tailnet",
        at: NOW,
        option: "keep",
        url: COMMENT,
      },
      // Sent is not acted on: the receipt still awaits the station's own word.
      receipt: expect.objectContaining({
        state: "awaiting-receipt",
        outcome: null,
      }),
    });
    const log = readActs(actLogPath(root));
    if (!log.ok) throw new Error(log.failure.reason);
    expect(log.value.acts.map((line) => [line.outcome, line.question])).toEqual(
      [
        ["started", question],
        ["sent", question],
      ],
    );
    expect(JSON.stringify(log.value.acts)).not.toContain("question-forged");
  });

  it("is left out where the line names none, or the act answers several", async () => {
    const act = route();
    // No line was written yet.
    expect(await act("/act/plan", ANSWER)).not.toHaveProperty("question");
    const asked = questionRecords([need], []);
    writeLine({ ...buildLine(input()), needs: asked }, "{}", root);
    for (const body of [
      { ...ANSWER, args: ["k3", "--approve"] },
      { ...ANSWER, args: ["--all", "--approve"] },
      // A key beside `--all` names the shared decision; the answer is to each.
      { ...ANSWER, args: ["k1", "--all", "--choose", "keep"] },
      // Framed again since this line: the station checks the framing it names.
      ...["--decision bbbbbbbbbbbb", "--decision=bbbbbbbbbbbb"].map(
        (bound) => ({
          ...ANSWER,
          args: ["k1", "--choose", "keep", ...bound.split(" ")],
        }),
      ),
      { ...ANSWER, address: `drive@${REPO}#8` },
    ])
      expect(await act("/act/plan", body)).not.toHaveProperty("question");
    expect(
      await act("/act/plan", {
        ...ANSWER,
        args: ["k1", "--choose", "keep", "--decision", DIGEST],
      }),
    ).toHaveProperty("question");
    // Two questions under one key and receiver: the answer names neither.
    writeLine(
      { ...buildLine(input()), needs: [...asked, ...asked] },
      "{}",
      root,
    );
    const several = await act("/act/plan", ANSWER);
    expect(several).not.toHaveProperty("question");
    expect(several).not.toHaveProperty("questionUnread");
  });

  it("says why, in the plan, the answer, the log and the server's own output, when the line did not read", async () => {
    stateDb(root).run(
      "INSERT INTO tick_line (id, run_id, line, receipt) VALUES (1, 'r', 'not JSON', '{}')",
    );
    const said = spyOn(console, "error").mockImplementation(() => undefined);
    const questionUnread = expect.stringContaining("not JSON");
    try {
      const act = route();
      const plan = await act("/act/plan", ANSWER);
      expect(plan).toMatchObject({ questionUnread });
      const { nonce, digest } = plan;
      expect(await act("/act/send", { nonce, digest })).toMatchObject({
        questionUnread,
      });
      expect(said.mock.calls[0]?.[0]).toContain("not JSON");
    } finally {
      said.mockRestore();
    }
    const log = readActs(actLogPath(root));
    if (!log.ok) throw new Error(log.failure.reason);
    expect(log.value.acts).toEqual([
      expect.objectContaining({ outcome: "started", questionUnread }),
      expect.objectContaining({ outcome: "sent", questionUnread }),
    ]);
  });
});
