/** What a check's and a judge's answer must be before it is frozen, and that a refusal quotes none of it. */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  openSecretScope,
  rememberSecret,
} from "../../plugin/shared/credentials.ts";
import { canonicalJson, sha256 } from "./canonical.ts";
import type { CaseManifest, IncompleteReason } from "./contract.ts";
import { decodeOutput } from "./output.ts";
import {
  type FrozenCheck,
  type FrozenJudge,
  parseCheckResponse,
  parseJudgeResponse,
  sanitizeDiagnostic,
} from "./responses.ts";
import { type SanitizePolicy, unsafeString } from "./sanitize.ts";

const MARKER = ["marker", "outside", "0451"].join("-");
const policy: SanitizePolicy = { version: 1, exact: [MARKER] };
const MAIL = ["someone", "example.com"].join("@");
const VENDOR = `ghp_${"a1B2".repeat(6)}`;
/** Text every refused response holds, so a reason that quotes one shows it. */
const CANARY = "zqcanary";

/** A manifest whose evidence is `ids`; those in `empty` were recorded without content. */
function manifest(
  name: string,
  ids: string[],
  empty: string[] = [],
): CaseManifest {
  const observedAt = "2026-12-16T00:00:00.000Z";
  const shared = { repository: "example/app", scope: "services/example" };
  const [base, head] = ["1".repeat(40), "2".repeat(40)];
  return {
    version: 1,
    study: "pilot",
    instance: "service-tests",
    case: name,
    ...shared,
    base,
    head,
    observedAt,
    sanitizer: "0".repeat(64),
    evidence: ids.map((id) => ({
      id,
      readerVersion: "1",
      ...shared,
      revision: head,
      observedAt,
      digest: empty.includes(id) ? null : sha256(id),
      bytes: 1,
      coverage: empty.includes(id) ? "unavailable" : "complete",
      gap: empty.includes(id) ? "reader not installed" : null,
    })),
    status: empty.length === 0 ? "complete" : "incomplete",
    missing: empty,
  };
}

const caseD = manifest("D", ["P", "R", "S"]);
const caseT = manifest("T", ["F", "O", "V", "W"]);

/** The protocol's own sample responses, in the order it gives them. */
const samples = [
  ...readFileSync(
    join(import.meta.dir, "../../docs/procedure-pilot.md"),
    "utf8",
  ).matchAll(/```json\n([\s\S]*?)```|`(\{"version":1[^`]*)`/g),
].map((match) => match[1] ?? match[2] ?? "");

type Fields = Record<string, unknown>;

const finding = (over: Fields = {}): Fields => ({
  id: "A",
  kind: "default",
  scope: "receipts",
  cause: "stale-default",
  evidence: ["R", "S"],
  claim: `The reference says on. ${CANARY}`,
  recommendation: "Document the default as off.",
  ...over,
});
const checkText = (over: Fields = {}): string =>
  JSON.stringify({
    version: 1,
    case: "D",
    status: "complete",
    findings: [finding()],
    ...over,
  });
const disposition = (over: Fields = {}): Fields => ({
  id: "A",
  decision: "confirm",
  evidence: ["R"],
  reason: `Both agree. ${CANARY}`,
  ...over,
});
const judgeText = (over: Fields = {}): string =>
  JSON.stringify({
    version: 1,
    case: "D",
    status: "complete",
    dispositions: [disposition()],
    additions: [],
    ...over,
  });

function frozen(text: string, of = caseD): FrozenCheck {
  const got = parseCheckResponse(text, of, policy);
  if (!got.ok) throw new Error(got.failure.reason);
  return got.value;
}
function judged(text: string, check: FrozenCheck, of = caseD): FrozenJudge {
  const got = parseJudgeResponse(text, of, check, policy);
  if (!got.ok) throw new Error(got.failure.reason);
  return got.value;
}

/** The code and reason a response is refused with, having checked that neither they nor a cause quote it. */
function refusal(
  text: string,
  check?: FrozenCheck,
): { code: IncompleteReason; reason: string } {
  const got = check
    ? parseJudgeResponse(text, caseD, check, policy)
    : parseCheckResponse(text, caseD, policy);
  if (got.ok) throw new Error("the response was accepted");
  expect(Object.keys(got.failure).sort()).toEqual(["code", "reason"]);
  for (const quoted of [CANARY, MARKER, MAIL, VENDOR])
    expect(got.failure.reason).not.toContain(quoted);
  return got.failure;
}

describe("the protocol's samples", () => {
  it("parse as written, the judge's against the check's frozen answer", () => {
    expect(samples).toHaveLength(4);
    const [d, dJudge, t, tJudge] = samples as [string, string, string, string];
    const checkD = frozen(d);
    expect(checkD.findings.map((one) => [one.id, one.evidence])).toEqual([
      ["A", ["R", "S"]],
    ]);
    expect(judged(dJudge, checkD)).toMatchObject({
      dispositions: [{ id: "A", decision: "uncertain" }],
      additions: [],
      redactions: 0,
    });
    const checkT = frozen(t, caseT);
    expect(checkT.findings[0]).toMatchObject({ id: "B", kind: "full-suite" });
    const judgeT = judged(tJudge, checkT, caseT);
    expect(judgeT.dispositions[0]?.decision).toBe("dismiss");
    expect(judgeT.additions.map((one) => one.id)).toEqual(["C"]);
  });
});

describe("a frozen response", () => {
  it("is the canonical text of the validated value, with its digest", () => {
    const spaced = JSON.stringify(JSON.parse(checkText()), null, 2);
    const one = frozen(`\n${spaced}\r\n`);
    expect(one.text).toBe(canonicalJson(JSON.parse(checkText())));
    expect(one.digest).toBe(sha256(one.text));
    expect(one).toEqual(frozen(checkText()));
    expect(one.redactions).toBe(0);
  });

  it("parses again to itself, masked prose included", () => {
    const claim = `Reads token: string and ${MAIL}.`;
    const one = frozen(checkText({ findings: [finding({ claim })] }));
    const again = frozen(one.text);
    expect(again).toEqual({ ...one, redactions: 0 });
    const judge = judged(
      judgeText({ dispositions: [disposition({ reason: claim })] }),
      one,
    );
    expect(judged(judge.text, one)).toEqual({ ...judge, redactions: 0 });
  });

  it("may report no findings, which a judge may add to", () => {
    const none = frozen(checkText({ findings: [] }));
    expect(none.findings).toEqual([]);
    const added = judged(
      judgeText({ dispositions: [], additions: [finding({ id: "N" })] }),
      none,
    );
    expect(added.additions).toHaveLength(1);
  });
});

describe("a pattern hit in prose", () => {
  it("is masked where it stands and counted, so the claim is kept", () => {
    const text = checkText({
      findings: [
        finding({
          claim: "The reference writes token: string for it.",
          recommendation: `Ask ${MAIL} about ${VENDOR}.`,
        }),
      ],
    });
    const got = frozen(text);
    expect(got.findings[0]).toMatchObject({
      claim: "The reference writes token=<redacted> for it.",
      recommendation: "Ask <redacted> about <redacted>.",
    });
    expect(got.redactions).toBe(3);
    expect(unsafeString(JSON.parse(got.text), policy)).toBeNull();
  });

  it("counts a judge's reasons and additions together", () => {
    const got = judged(
      judgeText({
        dispositions: [disposition({ reason: `See ${MAIL}.` })],
        additions: [finding({ id: "N", claim: "Set password: x there." })],
      }),
      frozen(checkText()),
    );
    expect(got.redactions).toBe(2);
    expect(got.text).not.toContain(MAIL);
  });

  for (const field of ["id", "kind", "scope", "cause"])
    for (const hit of [MAIL, `password=${CANARY}`])
      it(`refuses the response when ${field} holds ${hit === MAIL ? "an address" : "a credential shape"}`, () => {
        const text = checkText({ findings: [finding({ [field]: hit })] });
        expect(refusal(text)).toMatchObject({
          code: "unsafe-output",
          reason: expect.stringContaining(`$.findings[0].${field} `),
        });
      });

  it("refuses the response when an evidence reference holds one", () => {
    const text = checkText({ findings: [finding({ evidence: ["R", MAIL] })] });
    expect(refusal(text)).toMatchObject({
      code: "unsafe-output",
      reason: expect.stringContaining("$.findings[0].evidence[1] "),
    });
  });
});

describe("an exact secret or a control character anywhere", () => {
  const inEscapes = (value: string) =>
    [...value]
      .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join("");
  const escaped = inEscapes(MARKER);
  const unsafe: [string, string, string][] = [
    [
      "in a claim",
      checkText({ findings: [finding({ claim: `x ${MARKER}` })] }),
      "$ ",
    ],
    [
      "written in escapes",
      checkText({ findings: [finding({ claim: "@" })] }).replace("@", escaped),
      "$ ",
    ],
    [
      "a control character in a field the format does not have",
      checkText({ [`a${CANARY}`]: [{ b: "@" }] }).replace("@", "\\u001b"),
      "$.<unknown key>[0].<unknown key> ",
    ],
    [
      "a control character in a key",
      checkText({ "@": 1 }).replace("@", "\\u001b"),
      "$.<key 5> ",
    ],
    ["an invisible character", checkText({ "\u200b": 1 }), "$.<key 5> "],
    ["in text that is no JSON", `oops ${MARKER}`, "$ "],
    [
      "a terminal escape",
      checkText({ findings: [finding({ claim: `x\u001b[2J` })] }),
      "$.findings[0].claim ",
    ],
    [
      "a carriage return",
      checkText({ findings: [finding({ recommendation: "x\r\ny" })] }),
      "$.findings[0].recommendation ",
    ],
    [
      "half a surrogate pair",
      checkText({ findings: [finding({ claim: "@" })] }).replace(
        "@",
        "\\ud83d",
      ),
      "$.findings[0].claim ",
    ],
  ];
  for (const [name, text, place] of unsafe)
    it(`makes the output unsafe: ${name}`, () => {
      const got = refusal(text);
      expect(got.code).toBe("unsafe-output");
      expect(got.reason).toStartWith(place);
    });

  it("counts a secret this process remembers as one, for a judge too", () => {
    const check = frozen(checkText());
    const close = openSecretScope("responses-test");
    try {
      const secret = ["opaque", "remembered", CANARY].join("_");
      rememberSecret(secret);
      const claim = checkText({ findings: [finding({ claim: secret })] });
      expect(refusal(claim).code).toBe("unsafe-output");
      const hidden = claim.replace(secret, inEscapes(secret));
      expect(hidden).not.toContain(secret);
      expect(refusal(hidden).code).toBe("unsafe-output");
      const reason = judgeText({
        dispositions: [disposition({ reason: `so ${secret}` })],
      });
      expect(refusal(reason, check).code).toBe("unsafe-output");
    } finally {
      close();
    }
  });
});

describe("a malformed check response", () => {
  const twice = (key: string, first: string) =>
    checkText().replace(`{"${key}"`, `{"${first}":"${CANARY}","${key}"`);
  const noObject = "$ is not one JSON object and nothing else";
  const keyTwice = "$ gives one key twice in an object";
  const strangeField = "has a field the format does not have";
  const tooMany = "$.findings is not a list of at most 50 entries";
  const malformed: [name: string, text: string, reason: string][] = [
    ["nothing", "", noObject],
    ["prose", `I found ${CANARY}`, noObject],
    ["a bare word", CANARY, noObject],
    ["a fenced block", `\`\`\`json\n${checkText()}\n\`\`\``, noObject],
    ["a byte order mark first", `\ufeff${checkText()}`, noObject],
    ["two objects", `${checkText()}\n${checkText()}`, noObject],
    ["text after the object", `${checkText()} ${CANARY}`, noObject],
    ["a list", `[${checkText()}]`, noObject],
    ["null", "null", noObject],
    ["a key twice", twice("version", "case"), keyTwice],
    ["a key twice through an escape", twice("version", "c\\u0061se"), keyTwice],
    ["a nested key twice", twice("id", "claim"), keyTwice],
    [
      "nesting without end",
      `${'{"a":'.repeat(9000)}1${"}".repeat(9000)}`,
      "$ nests over 16 levels",
    ],
    ["an unknown key", checkText({ [CANARY]: 1 }), `$ ${strangeField}`],
    [
      "a key of the prototype",
      `{"__proto__":{},${checkText().slice(1)}`,
      `$ ${strangeField}`,
    ],
    ["no findings", checkText({ findings: undefined }), "$ has no findings"],
    ["findings that are no list", checkText({ findings: {} }), tooMany],
    ["another version", checkText({ version: 2 }), "$.version is not 1"],
    ["a version in text", checkText({ version: "1" }), "$.version is not 1"],
    [
      "another case",
      checkText({ case: CANARY }),
      "$.case is not the case that was asked about",
    ],
    [
      "a case in another type",
      checkText({ case: ["D"] }),
      "$.case is not the case that was asked about",
    ],
    [
      "an unknown status",
      checkText({ status: CANARY }),
      "$.status is not complete",
    ],
    [
      "a finding that is no object",
      checkText({ findings: [CANARY] }),
      "$.findings[0] is not an object",
    ],
    [
      "too many findings",
      checkText({
        findings: Array.from({ length: 51 }, (_, i) =>
          finding({ id: `f${i}` }),
        ),
      }),
      tooMany,
    ],
    [
      "one identifier twice",
      checkText({ findings: [finding(), finding({ scope: "other" })] }),
      "$.findings[1].id already names another finding",
    ],
  ];
  const name = "is not 1 to 64 letters, digits, dots, hyphens and underscores";
  const line = "is not one line of 1 to 256 characters";
  const blank = "is not text, or is blank";
  /** A change to the one finding, and what is then said of `$.findings[0]`. */
  const badFields: [name: string, over: Fields, reason: string][] = [
    ["an unknown key in a finding", { [CANARY]: 1 }, ` ${strangeField}`],
    ["a missing cause", { cause: undefined }, " has no cause"],
    ["an identifier with a space", { id: `a ${CANARY}` }, `.id ${name}`],
    ["an identifier too long", { id: "a".repeat(65) }, `.id ${name}`],
    ["a kind that is a number", { kind: 3 }, ".kind is not text"],
    ["an empty scope", { scope: "" }, `.scope ${line}`],
    ["a scope over lines", { scope: `a\n${CANARY}` }, `.scope ${line}`],
    ["a scope too long", { scope: "s".repeat(257) }, `.scope ${line}`],
    ["a blank claim", { claim: " \n" }, `.claim ${blank}`],
    [
      "a claim too long",
      { claim: "c".repeat(2001) },
      ".claim is over 2000 characters",
    ],
    [
      "a claim too long until it is masked",
      { claim: `token=${"a1B2".repeat(600)}` },
      ".claim is over 2000 characters",
    ],
    [
      "a claim too long once masked",
      { claim: `${"c".repeat(1992)} token:x` },
      ".claim is over 2000 characters once masked",
    ],
    [
      "a null recommendation",
      { recommendation: null },
      `.recommendation ${blank}`,
    ],
    [
      "evidence that is no list",
      { evidence: "R" },
      ".evidence is not a list of at most 3 entries",
    ],
    ["no evidence", { evidence: [] }, ".evidence cites no evidence"],
    [
      "evidence twice",
      { evidence: ["R", "R"] },
      ".evidence cites one piece of evidence twice",
    ],
    [
      "evidence that is a number",
      { evidence: [1] },
      ".evidence[0] is not text",
    ],
    [
      "evidence outside the case",
      { evidence: ["R", "F"] },
      ".evidence[1] is no evidence this case holds",
    ],
  ];
  for (const [what, text, reason] of [
    ...malformed,
    ...badFields.map(([what, over, rule]): [string, string, string] => [
      what,
      checkText({ findings: [finding(over)] }),
      `$.findings[0]${rule}`,
    ]),
  ])
    it(`is ${what}`, () => {
      expect(refusal(text)).toEqual({ code: "malformed-response", reason });
    });

  it("refuses a claim or recommendation that names the check, its report or an author", () => {
    for (const [place, over] of [
      ["$.findings[0].claim", { claim: "The check missed this." }],
      ["$.findings[0].claim", { claim: "I found the default is off." }],
      [
        "$.findings[0].claim",
        { claim: "The model identified this missing test." },
      ],
      ["$.findings[0].claim", { claim: "The automated checker missed this." }],
      [
        "$.findings[0].claim",
        { claim: "The LLM noticed a missing test owner." },
      ],
      [
        "$.findings[0].claim",
        { claim: "Baseline report omitted this coverage gap." },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: "Document what the assisted report says." },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: "Fix the finding in the judge's report." },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: "Follow the model's recommendation." },
      ],
      [
        "$.findings[0].claim",
        { claim: 'The issue was "the model identified this".' },
      ],
      [
        "$.findings[0].claim",
        { claim: "The issue was `the model identified this`." },
      ],
      [
        "$.findings[0].claim",
        { claim: 'The note says "I found the default is off".' },
      ],
      [
        "$.findings[0].claim",
        { claim: 'The note says "baseline report omitted this".' },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: 'Follow "model\'s" recommendation.' },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: 'Follow "model\'s." recommendation.' },
      ],
      [
        "$.findings[0].recommendation",
        { recommendation: "Follow `judge's` advice." },
      ],
    ] as const)
      expect(
        parseCheckResponse(
          checkText({ findings: [finding(over)] }),
          caseD,
          policy,
        ),
      ).toMatchObject({
        ok: false,
        failure: {
          code: "unblinded-output",
          reason: expect.stringContaining(place),
        },
      });
    // A disposition's reason is no part of the packet.
    expect(
      parseJudgeResponse(judgeText(), caseD, frozen(checkText()), policy),
    ).toMatchObject({ ok: true });
  });

  it.each([
    'Follow "model’s" recommendations.',
    "Follow `checker’s` advice.",
    "Baseline report: missing test owner.",
  ])("refuses the authorship clue in %s", (claim) => {
    expect(
      parseCheckResponse(
        checkText({ findings: [finding({ claim })] }),
        caseD,
        policy,
      ),
    ).toMatchObject({ ok: false, failure: { code: "unblinded-output" } });
  });

  it("allows ordinary repository paths, areas, settings and quoted values in claims and recommendations", () => {
    for (const over of [
      {
        claim: "No change area holds services/us/config.ts.",
        recommendation:
          "Give services/us/config.ts an area that names its tests.",
      },
      {
        claim:
          "No area of packages/baseline/index.ts (baseline) names its own tests.",
        recommendation:
          "Give packages/baseline/index.ts an area that names its tests.",
      },
      {
        claim:
          'CONFIGURATION.md gives "baseline" as the default of config.baseline.',
        recommendation:
          'Does leaving config.baseline out amount to "baseline"?',
      },
      {
        claim:
          'CONFIGURATION.md says that baseline has "no default". Limit is US$20 in us-east-1 (i.e. I/O bound).',
        recommendation:
          'Set `assisted` and `us` in `src/my/config.ts` instead of "I".',
      },
    ])
      expect(
        parseCheckResponse(
          checkText({ findings: [finding(over)] }),
          caseD,
          policy,
        ),
      ).toMatchObject({ ok: true });
  });

  it("refuses a judge addition that names the check, its report or an author", () => {
    const check = frozen(checkText());
    const addition = finding({
      id: "C",
      claim: "The check missed this gap.",
      recommendation: "Restore the test.",
    });
    expect(
      parseJudgeResponse(
        judgeText({ additions: [addition] }),
        caseD,
        check,
        policy,
      ),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "unblinded-output",
        reason: expect.stringContaining("$.additions[0].claim"),
      },
    });
  });

  it("cites evidence that has no content", () => {
    const partial = manifest("D", ["P", "R", "S"], ["S"]);
    const got = parseCheckResponse(checkText(), partial, policy);
    expect(got).toMatchObject({
      ok: false,
      failure: {
        code: "malformed-response",
        reason: expect.stringContaining("$.findings[0].evidence[1] "),
      },
    });
  });

  it("takes the bounds themselves", () => {
    const findings = Array.from({ length: 50 }, (_, i) =>
      finding({ id: `${i}-`.padEnd(64, "x"), claim: "c", recommendation: "r" }),
    );
    expect(frozen(checkText({ findings })).findings).toHaveLength(50);
    const long = finding({ claim: "c".repeat(2000), scope: "s".repeat(256) });
    expect(frozen(checkText({ findings: [long] })).findings).toHaveLength(1);
  });

  it("is told apart from one that says it could not finish, which failed", () => {
    expect(refusal(checkText({ status: "incomplete" })).code).toBe(
      "check-failed",
    );
    const check = frozen(checkText());
    expect(refusal(judgeText({ status: "incomplete" }), check).code).toBe(
      "malformed-response",
    );
  });
});

describe("a response over 64 KiB", () => {
  it("is too large, counted in bytes and before it is read", () => {
    const room = 64 * 1024 - Buffer.byteLength(checkText());
    expect(frozen(checkText() + " ".repeat(room)).findings).toHaveLength(1);
    expect(refusal(checkText() + " ".repeat(room + 1)).code).toBe("too-large");
    expect(refusal(`${"é".repeat(33_000)}${MARKER}`).code).toBe("too-large");
  });
});

describe("a malformed judge response", () => {
  const check = frozen(
    checkText({ findings: [finding(), finding({ id: "B", scope: "other" })] }),
  );
  const both = [disposition(), disposition({ id: "B" })];
  const undecided = "names no finding of the check that is still undecided";
  const taken = "already names another finding";
  const malformed: [name: string, over: Fields, reason: string][] = [
    [
      "leaves a finding out",
      { dispositions: [disposition()] },
      "$.dispositions leaves 1 of the check's findings out",
    ],
    [
      "decides one finding twice",
      { dispositions: [...both, disposition({ decision: "dismiss" })] },
      `$.dispositions[2].id ${undecided}`,
    ],
    [
      "decides a finding the check did not make",
      { dispositions: [...both, disposition({ id: CANARY })] },
      `$.dispositions[2].id ${undecided}`,
    ],
    [
      "gives another decision",
      {
        dispositions: [
          disposition(),
          disposition({ id: "B", decision: CANARY }),
        ],
      },
      "$.dispositions[1].decision is none of confirm, dismiss, uncertain",
    ],
    [
      "gives no reason",
      { dispositions: [disposition(), disposition({ id: "B", reason: "" })] },
      "$.dispositions[1].reason is not text, or is blank",
    ],
    [
      "cites evidence outside the case",
      {
        dispositions: [
          disposition(),
          disposition({ id: "B", evidence: ["W"] }),
        ],
      },
      "$.dispositions[1].evidence[0] is no evidence this case holds",
    ],
    [
      "adds a finding under a baseline one's name",
      { additions: [finding()] },
      `$.additions[0].id ${taken}`,
    ],
    [
      "adds one name twice",
      { additions: [finding({ id: "N" }), finding({ id: "N" })] },
      `$.additions[1].id ${taken}`,
    ],
    [
      "adds an ungrounded finding",
      { additions: [finding({ id: "N", evidence: [] })] },
      "$.additions[0].evidence cites no evidence",
    ],
    [
      "adds too many",
      {
        additions: Array.from({ length: 51 }, (_, i) =>
          finding({ id: `n${i}` }),
        ),
      },
      "$.additions is not a list of at most 50 entries",
    ],
    ["has no additions field", { additions: undefined }, "$ has no additions"],
    [
      "answers another case",
      { case: "T" },
      "$.case is not the case that was asked about",
    ],
    [
      "has the check's fields",
      { findings: [] },
      "$ has a field the format does not have",
    ],
  ];
  for (const [name, over, reason] of malformed)
    it(name, () => {
      const text = judgeText({ dispositions: both, ...over });
      expect(refusal(text, check)).toEqual({
        code: "malformed-response",
        reason,
      });
    });

  it("accepts exactly one disposition per finding, in any order", () => {
    const got = judged(judgeText({ dispositions: [...both].reverse() }), check);
    expect(got.dispositions.map((one) => one.id)).toEqual(["B", "A"]);
  });
});

describe("sanitizeDiagnostic", () => {
  it("masks and strips what a local record may not hold", () => {
    const close = openSecretScope("diagnostic-test");
    try {
      const secret = ["opaque", "remembered", "diagnostic"].join("_");
      rememberSecret(secret);
      const split = `${secret.slice(0, 5)}\u0000${secret.slice(5)}`;
      const got = sanitizeDiagnostic(
        `\u001b[31merror\u001b[0m at ${MARKER}/x\r\n\tkey ${VENDOR} ${secret} ${split} ${MAIL}\n`,
        policy,
      );
      expect(got).toBe(
        "[31merror[0m at <redacted>/x\n\tkey <redacted> <redacted> <redacted> <redacted>",
      );
    } finally {
      close();
    }
  });

  it("keeps the end of a long text, where a failing program says why, and says it was cut", () => {
    const got = sanitizeDiagnostic(`${"😀".repeat(5000)} the end`, policy);
    expect(got.length).toBeLessThanOrEqual(2000);
    expect(got).toStartWith("(cut) ");
    expect(got).toEndWith("😀 the end");
    expect(got.isWellFormed()).toBe(true);
  });

  describe("of error output that was dropped at its bound", () => {
    const DROPPED = "[the rest of standard error was dropped at its bound]";
    /** What a check printed, as it arrives when its bound was `keep` characters. */
    const cutAt = (printed: string, keep: number): string => {
      const read = decodeOutput(
        { bytes: new Uint8Array(0), exceeded: false },
        {
          bytes: new TextEncoder().encode(printed).slice(0, keep),
          exceeded: true,
        },
      );
      if (!read.ok) throw new Error(read.failure.reason);
      return read.value.stderr;
    };
    const spaced = ["correct", "horse", "battery 0451"].join(" ");
    const values: [string, string, SanitizePolicy][] = [
      ["a value the policy names", MARKER, policy],
      ["one that holds spaces", spaced, { version: 1, exact: [spaced] }],
      [
        "one written as codes",
        [...MARKER]
          .map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
          .join(""),
        policy,
      ],
      ["a credential of a known shape", VENDOR, policy],
    ];
    for (const [what, value, named] of values)
      it(`leaves no part of ${what} that the bound cut`, () => {
        const before = `${"line of words\n".repeat(40)}at `;
        for (let kept = 1; kept < value.length; kept++) {
          const text = cutAt(`${before}${value} more`, before.length + kept);
          const got = sanitizeDiagnostic(text, named);
          expect(got).toEndWith(DROPPED);
          expect(got).toStartWith("line of words\n");
          expect(got.replace(DROPPED, "")).toMatch(
            /^(?:line of words\n)*(?:line(?: of)?)?(?: ?at)?(?: <redacted>)?\s*$/,
          );
        }
      });

    it("keeps no part of a remembered secret, or of text without a space", () => {
      const close = openSecretScope("diagnostic-cut");
      try {
        const secret = ["opaque", "remembered phrase"].join(" ");
        rememberSecret(secret);
        const before = "line of words\n".repeat(40);
        const text = cutAt(before + secret, before.length + secret.length - 2);
        const got = sanitizeDiagnostic(text, { version: 1, exact: [] });
        expect(got).not.toContain("opaque");
        expect(got).toContain("line of words");
      } finally {
        close();
      }
      expect(sanitizeDiagnostic(cutAt("x".repeat(500), 400), policy)).toBe(
        DROPPED,
      );
    });
  });

  it("masks before it cuts, so no half of a secret is left at the edge", () => {
    for (let pad = 1960; pad < 2010; pad++) {
      const got = sanitizeDiagnostic(`${MARKER}${"x".repeat(pad)}`, policy);
      expect(got).not.toMatch(/outside|0451/);
    }
  });
});
