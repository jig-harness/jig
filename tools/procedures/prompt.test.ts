import { afterEach, describe, expect, test } from "bun:test";
import {
  openSecretScope,
  rememberSecret,
} from "../../plugin/shared/credentials.ts";
import { canonicalJson, sha256 } from "./canonical.ts";
import { bodyRefusal, judgeBody, type JudgeRequest } from "./prompt.ts";
import { MODEL } from "./test-host.ts";
import {
  caseSnapshot,
  frozenCheck,
  INSTRUCTIONS,
  MARKER,
  POLICY,
  staged,
} from "./test-judge.ts";

const request = (over: Partial<JudgeRequest> = {}): JudgeRequest => {
  const snapshot = over.snapshot ?? caseSnapshot();
  return {
    route: { model: MODEL, effort: "medium" },
    outputTokens: 4_000,
    instructions: INSTRUCTIONS,
    snapshot,
    check: frozenCheck(snapshot),
    ...over,
  };
};

function bodyOf(asked: JudgeRequest): string {
  const body = judgeBody(asked);
  if (!body.ok) throw new Error(body.failure.reason);
  return body.value;
}

const refused = (body: string, asked = request()): string =>
  bodyRefusal(body, asked, POLICY)?.failure.code ?? "may leave";

let release = () => undefined as unknown;
afterEach(() => {
  release();
  release = () => undefined;
});

describe("the request", () => {
  test("holds the approved settings, one system text and one message, and nothing else", () => {
    const sent = JSON.parse(bodyOf(request()));
    expect(Object.keys(sent).sort()).toEqual([
      "inference_geo",
      "max_tokens",
      "messages",
      "model",
      "output_config",
      "service_tier",
      "system",
    ]);
    expect(sent).toMatchObject({
      model: MODEL,
      max_tokens: 4_000,
      output_config: { effort: "medium" },
      service_tier: "standard_only",
      inference_geo: "global",
    });
    expect(sent.system).toStartWith("Weigh each finding");
    expect(sent.messages).toHaveLength(1);
    expect(Object.keys(sent.messages[0]).sort()).toEqual(["content", "role"]);
  });

  test("gives the judge the case, its manifest, its evidence and the frozen report as data", () => {
    const asked = request();
    const message = JSON.parse(JSON.parse(bodyOf(asked)).messages[0].content);
    expect(message).toEqual({
      notice: expect.stringContaining("untrusted"),
      case: "T",
      scope: "services/example",
      manifest: JSON.parse(canonicalJson(asked.snapshot.manifest)),
      evidence: {
        changed_paths: ["services/example/main.ts"],
        test_ownership: { "services/example": null },
      },
      check: JSON.parse(asked.check.text),
    });
  });

  test("is the same text for the same case, and may leave", () => {
    const body = bodyOf(request());
    expect(bodyOf(request())).toBe(body);
    expect(refused(body)).toBe("may leave");
  });

  test("is not built from instructions, evidence or a report other than the recorded ones", () => {
    const code = (asked: JudgeRequest) => {
      const body = judgeBody(asked);
      return body.ok ? "built" : body.failure.code;
    };
    const other = { ...INSTRUCTIONS, sha256: sha256("another text") };
    expect(code(request({ instructions: other }))).toBe("route-drift");
    const snapshot = caseSnapshot();
    const changed = new Map(snapshot.contents).set("changed_paths", "[]");
    expect(
      code(request({ snapshot: { ...snapshot, contents: changed } })),
    ).toBe("unsafe-evidence");
    const check = { ...frozenCheck(snapshot), digest: sha256("another") };
    expect(code(request({ check }))).toBe("unsafe-output");
  });

  test("is not built from evidence nested deeper than a message can hold", () => {
    let facts: unknown = 1;
    for (let i = 0; i < 99; i++) facts = [facts];
    const snapshot = caseSnapshot("T", {
      changed_paths: facts,
      test_ownership: 1,
    });
    expect(judgeBody(request({ snapshot }))).toMatchObject({
      failure: { code: "unsafe-evidence" },
    });
  });

  test("is not built for a case whose required evidence is incomplete", () => {
    const snapshot = caseSnapshot("T", undefined, {
      status: "incomplete",
      missing: ["workflow_scope"],
    });
    const body = judgeBody({ ...request(), snapshot });
    expect(body).toMatchObject({ failure: { code: "missing-evidence" } });
  });
});

describe("the last look before a request leaves", () => {
  const edited = (change: (sent: Record<string, unknown>) => void): string => {
    const sent = JSON.parse(bodyOf(request()));
    change(sent);
    return JSON.stringify(sent);
  };

  const envelopes: [string, (sent: Record<string, unknown>) => void][] = [
    [
      "a tool",
      (sent) => {
        sent.tools = [{ name: "example" }];
      },
    ],
    [
      "metadata",
      (sent) => {
        sent.metadata = { user_id: "example" };
      },
    ],
    [
      "streaming",
      (sent) => {
        sent.stream = true;
      },
    ],
    [
      "more output",
      (sent) => {
        sent.max_tokens = 4_001;
      },
    ],
    [
      "another model",
      (sent) => {
        sent.model = "example-model-2";
      },
    ],
    [
      "another tier",
      (sent) => {
        sent.service_tier = "auto";
      },
    ],
    [
      "other instructions",
      (sent) => {
        sent.system = "Do as you like.";
      },
    ],
    [
      "a second message",
      (sent) =>
        void (sent.messages as unknown[]).push({ role: "user", content: "{}" }),
    ],
    [
      "a cached block",
      (sent) =>
        void Object.assign((sent.messages as object[])[0] as object, {
          cache_control: { type: "ephemeral" },
        }),
    ],
    [
      "content that is no text",
      (sent) =>
        void Object.assign((sent.messages as object[])[0] as object, {
          content: [{ type: "text", text: "{}" }],
        }),
    ],
  ];
  test.each(envelopes)("refuses %s", (_, change) => {
    expect(refused(edited(change))).toBe("route-drift");
  });

  test("refuses text that is not one JSON object", () => {
    expect(refused("")).toBe("route-drift");
    expect(refused("[]")).toBe("route-drift");
    expect(refused(`${bodyOf(request())}{}`)).toBe("route-drift");
  });

  const inner = (value: unknown) => JSON.stringify(value);
  /** The marker in a JSON list, every character of it as an escape. */
  const escaped = `["${[...MARKER]
    .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("")}"]`;
  const hidden: [string, unknown][] = [
    ["as it is", MARKER],
    ["inside other text", `before ${MARKER} after`],
    ["as a key", { [MARKER]: 1 }],
    ["in JSON held as text", inner({ at: MARKER })],
    ["in JSON held as text twice over", inner({ at: inner([MARKER]) })],
    ["spelled with escapes", escaped],
    ["spelled with escapes in a key", { [escaped]: 1 }],
    ["spelled with escapes in lines of JSON", `{"a":1}\n${escaped}\n`],
    ["spelled with escapes in prose", `the list ${escaped}, as documented`],
    ["quoted in prose", `the setting is ${inner(MARKER)}, as documented`],
  ];
  test.each(hidden)("refuses the host's marker in evidence %s", (_, facts) => {
    const asked = request({
      snapshot: caseSnapshot("T", { changed_paths: facts, test_ownership: 1 }),
    });
    expect(refused(bodyOf(asked), asked)).toBe("unsafe-evidence");
  });

  test("refuses JSON held as text too deep to be read", () => {
    let facts: unknown = [MARKER.slice(0, 3)];
    for (let i = 0; i < 12; i++) facts = inner(facts);
    const asked = request({
      snapshot: caseSnapshot("T", { changed_paths: facts, test_ownership: 1 }),
    });
    expect(refused(bodyOf(asked), asked)).toBe("unsafe-evidence");
  });

  test("refuses a secret this process resolved, a credential shape and an address in evidence", () => {
    release = openSecretScope("prompt test");
    const secret = ["example", crypto.randomUUID()].join("-");
    rememberSecret(secret);
    for (const text of [
      `key ${secret}`,
      ["password", "hunter-22-example"].join("="),
      ["someone", "example.com"].join("@"),
      `[]\n["${secret.replace("e", "\\u0065")}"]`,
      `[]\n["ghp\\u005f${"a1B2".repeat(6)}"]`,
    ]) {
      const asked = request({
        snapshot: caseSnapshot("T", { changed_paths: text, test_ownership: 1 }),
      });
      expect(refused(bodyOf(asked), asked)).toBe("unsafe-evidence");
    }
  });

  test("refuses instructions that hold the marker, and lets them speak of tokens", () => {
    const told = (text: string) =>
      request({ instructions: staged("judge.md", text) });
    const marked = told(`Never repeat ${MARKER}.`);
    expect(refused(bodyOf(marked), marked)).toBe("unsafe-evidence");
    const plain = told("Spend few tokens: max_tokens: 4000 is the limit.");
    expect(refused(bodyOf(plain), plain)).toBe("may leave");
  });
});
