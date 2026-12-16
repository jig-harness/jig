/** What the sanitizer masks, what it reports, and that text it returned is text it has nothing left to say about. */
import { describe, expect, it } from "bun:test";
import {
  openSecretScope,
  rememberSecret,
} from "../../plugin/shared/credentials.ts";
import {
  forbiddenString,
  holdsSecret,
  maskForRecord,
  policyDigest,
  type SanitizePolicy,
  sanitizeText,
  sanitizeValue,
  unsafeString,
} from "./sanitize.ts";

/** Values a host would name, assembled here so no scanner reads one in the source. */
const HOME = ["", "srv", "synthetic-home"].join("/");
const MARKER = ["marker", "outside", "0451"].join("-");
const policy: SanitizePolicy = { version: 1, exact: [HOME, MARKER] };
const none: SanitizePolicy = { version: 1, exact: [] };
const MAIL = ["someone", "example.com"].join("@");
const VENDOR = `ghp_${"a1B2".repeat(6)}`;

describe("sanitizeText", () => {
  it("returns a clean text as it is, its tabs and newlines included", () => {
    const text = "const a = 1;\n\treturn `é 😀`;\n";
    expect(sanitizeText(text, policy)).toEqual({
      text,
      exact: false,
      masked: 0,
      control: false,
    });
  });

  it("masks every exact value the policy names and says there was one", () => {
    const got = sanitizeText(`read ${HOME}/a and ${MARKER}, ${MARKER}`, policy);
    expect(got.exact).toBe(true);
    expect(got.text).toBe("read <redacted>/a and <redacted>, <redacted>");
  });

  it("masks a private key, whole or cut off, and an access key's identifier", () => {
    const kind = ["PRIVATE", "KEY"].join(" ");
    const begin = `-----BEGIN RSA ${kind}-----\nProc-Type: 4\n${"Ab1+".repeat(9)}`;
    const whole = `a\n${begin}\n-----END RSA ${kind}-----\nb`;
    expect(sanitizeText(whole, none).text).toBe("a\n<redacted>\nb");
    expect(sanitizeText(`a\n${begin}`, none).text).toBe("a\n<redacted>");
    const id = `AKIA${"Q2R7".repeat(4)}`;
    expect(sanitizeText(`id ${id}.`, none).text).toBe("id <redacted>.");
    expect(unsafeString(id, none)).not.toBeNull();
    expect(sanitizeText(`key_${id}`, none).text).toBe("key_<redacted>");
  });

  it("reads a braced escape, and one past the last character as nothing", () => {
    const braced = HOME.replaceAll("/", "\\u{00002f}");
    expect(sanitizeText(`"${braced}"`, policy).exact).toBe(true);
    const past = `${MARKER.slice(0, 3)}\\u{ffffff}${MARKER.slice(3)}`;
    expect(sanitizeText(past, policy).exact).toBe(true);
  });

  it("finds an exact value as JSON escapes it and one split by a control character", () => {
    const odd = 'a"b\\c\nd-odd-marker';
    const oddPolicy: SanitizePolicy = { version: 1, exact: [odd] };
    const escaped = sanitizeText(JSON.stringify({ at: odd }), oddPolicy);
    expect(escaped.exact).toBe(true);
    expect(escaped.text).toBe('{"at":"<redacted>"}');
    const split = `${MARKER.slice(0, 4)}\u0000${MARKER.slice(4)}`;
    const got = sanitizeText(split, policy);
    expect(got).toEqual({
      text: "<redacted>",
      exact: true,
      masked: 0,
      control: true,
    });
  });

  /** `text` with every character written as a JSON escape. */
  const inEscapes = (text: string, form = "\\u"): string =>
    [...text]
      .map((c) => {
        const code = c.charCodeAt(0).toString(16);
        return form + code.padStart(form === "\\x" ? 2 : 4, "0");
      })
      .join("");
  const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);
  const slashes = HOME.replaceAll("/", "\\/");
  const spelled: [string, string][] = [
    ["its slashes escaped", slashes],
    ["its slashes escaped in JSON held as text", quoted(slashes)],
    ["its first character as a code", `\\u002F${HOME.slice(1)}`],
    ["every character as a code", inEscapes(HOME)],
    ["every character as a two-digit code", inEscapes(HOME, "\\x")],
    [
      "an invisible character between two codes",
      `${inEscapes(HOME.slice(0, 5))}\\u200b${HOME.slice(5)}`,
    ],
    ["codes four texts deep", quoted(quoted(quoted(inEscapes(HOME))))],
  ];
  for (const [how, hidden] of spelled)
    it(`masks a whole text that holds an exact value with ${how}`, () => {
      const lines = `{"a":1}\n{"at":"${hidden}/x"}\n`;
      expect(lines).not.toContain(HOME);
      const got = sanitizeText(lines, policy);
      expect(got).toMatchObject({ text: "<redacted>", exact: true });
      expect(sanitizeValue([lines], policy).ok).toBe(false);
      expect(forbiddenString([lines], policy)).toBe("$[0]");
      expect(holdsSecret(lines, policy)).toBe(true);
      expect(maskForRecord(lines, policy)).toBe("<redacted>");
    });

  it("masks a whole text that hides a credential or an address behind escapes", () => {
    for (const hidden of [
      VENDOR.replace("p", "\\u0070"),
      MAIL.replace("@", "\\u0040"),
      `log\\n${VENDOR}`,
      '{\\"password\\": \\"hunter-22\\"}',
    ]) {
      const text = `{"line":"${hidden}"}\n{}`;
      const got = sanitizeText(text, none);
      expect(got).toMatchObject({ text: "<redacted>", exact: false });
      expect(got.masked).toBeGreaterThan(0);
      expect(unsafeString([text], none)).toBe("$[0]");
    }
  });

  it("finds a remembered secret behind escapes, outside every digest", () => {
    const close = openSecretScope("sanitize-escapes");
    try {
      const secret = ["opaque", "remembered", "value"].join("_");
      rememberSecret(secret);
      const text = `{"a":"${inEscapes(secret)}"}`;
      expect(sanitizeText(text, none)).toMatchObject({ text, masked: 0 });
      expect(unsafeString([text], none)).toBe("$[0]");
      expect(forbiddenString([text], none)).toBe("$[0]");
      expect(holdsSecret(text, none)).toBe(true);
      expect(maskForRecord(text, none)).toBe("<redacted>");
    } finally {
      close();
    }
  });

  it("leaves text with harmless escapes as it is", () => {
    const text =
      'const re = /^\\/api\\/(\\w+)\\u001b\\x41$/;\nconst s = "a\\\\b \\"c\\"\\n";';
    expect(sanitizeText(text, policy)).toEqual({
      text,
      exact: false,
      masked: 0,
      control: false,
    });
  });

  it("masks a text whose escapes are nested too deep to read", () => {
    let text = "\\u0061";
    for (let i = 0; i < 7; i++) text = quoted(text);
    expect(sanitizeText(text, none)).toMatchObject({ text, masked: 0 });
    for (const deep of [quoted(text), "\\".repeat(100_000)])
      expect(sanitizeText(deep, none)).toMatchObject({
        text: "<redacted>",
        masked: 1,
      });
  });

  it("finds an exact value that itself holds a control character", () => {
    const keyed: SanitizePolicy = {
      version: 1,
      exact: ["line one\r\nline two"],
    };
    const got = sanitizeText("x line one\r\nline two y", keyed);
    expect(got.exact).toBe(true);
    expect(got.text).toBe("x <redacted> y");
  });

  it("ignores an empty exact value, which names nothing", () => {
    const got = sanitizeText("plain", { version: 1, exact: [""] });
    expect(got).toMatchObject({ text: "plain", exact: false });
  });

  it("masks credential shapes, addresses and account identifiers, and counts them", () => {
    const got = sanitizeText(
      `key ${VENDOR} of ${MAIL}, password: hunter-22 done`,
      none,
    );
    expect(got.text).toBe(
      "key <redacted> of <redacted>, password=<redacted> done",
    );
    expect(got).toMatchObject({ exact: false, masked: 3, control: false });
  });

  it("counts nothing for text that is already masked", () => {
    const text = "password=<redacted> and token: <redacted> in the reference";
    expect(sanitizeText(text, none)).toMatchObject({ text, masked: 0 });
  });

  it("removes control characters, half a surrogate pair and text-reordering marks", () => {
    const got = sanitizeText(
      "a\u001b[31mb\r\n\u007f\u0085\ud800c\u202ed",
      none,
    );
    expect(got).toMatchObject({ text: "a[31mb\ncd", control: true, masked: 0 });
  });

  it("removes every invisible character, an emoji's joiner included", () => {
    const invisible =
      "\u00ad\u034f\u061c\u115f\u180e\u200b\u200d\u200e\u200f\u202e\u2060\u2066\u3164\ufe0f\ufeff\u{e0041}";
    for (const character of invisible) {
      const split = `${MARKER.slice(0, 4)}${character}${MARKER.slice(4)}`;
      expect(sanitizeText(split, policy)).toMatchObject({
        text: "<redacted>",
        exact: true,
        control: true,
      });
    }
    expect(sanitizeText("\u{1f469}\u200d\u{1f4bb}", none)).toMatchObject({
      text: "\u{1f469}\u{1f4bb}",
      control: true,
    });
  });

  it("never reads this process's remembered secrets, so every process gets one answer", () => {
    const close = openSecretScope("sanitize-test");
    try {
      const secret = ["opaque", "remembered", "value"].join("_");
      rememberSecret(secret);
      expect(sanitizeText(`x ${secret}`, none)).toMatchObject({
        text: `x ${secret}`,
        exact: false,
        masked: 0,
      });
      expect(unsafeString({ a: `x ${secret}` }, none)).toBe("$.a");
    } finally {
      close();
    }
  });

  it("leaves nothing a second pass would change, whatever the text", () => {
    const parts = [
      ..."=: \"'`\\[]{},;@.\n\t/-x",
      ..."token secret password api_key authorization Bearer Basic".split(" "),
      "<redacted>",
      VENDOR,
      ["eyJabcd", "efgh", ""].join("."),
      "a@b.co",
      "token:0123456789ab",
      HOME,
      "\u0007",
      "\\\\",
      "\\/",
      "\\n",
      "\\x40",
      "\\u0070",
      "\\u200b",
      HOME.replaceAll("/", "\\/"),
      VENDOR.replace("p", "\\u0070"),
      JSON.stringify(JSON.stringify({ token: VENDOR })),
    ];
    let seed = 20261216;
    const next = (below: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % below;
    };
    let twice = 0;
    for (let round = 0; round < 20_000; round++) {
      const text = Array.from(
        { length: 1 + next(12) },
        () => parts[next(parts.length)],
      ).join("");
      const first = sanitizeText(text, policy);
      const second = sanitizeText(first.text, policy);
      if (second.text !== first.text || second.masked > 0 || second.exact)
        twice++;
      if (unsafeString(first.text, policy) !== null) twice++;
    }
    expect(twice).toBe(0);
  });
});

describe("sanitizeValue", () => {
  it("sanitizes every string, keys included, and leaves the rest alone", () => {
    const got = sanitizeValue(
      { list: [`mail ${MAIL}`, 2, null, true], [MAIL]: { n: 1.5 } },
      none,
    );
    expect(got).toEqual({
      ok: true,
      value: {
        value: {
          "<redacted>": { n: 1.5 },
          list: ["mail <redacted>", 2, null, true],
        },
        masked: 2,
        control: false,
      },
    });
  });

  it("refuses an exact value by its place, never by its text", () => {
    const got = sanitizeValue({ a: [{ path: `${HOME}/x` }] }, policy);
    expect(got).toEqual({
      ok: false,
      failure: {
        code: "exact-value",
        reason: "$.a[0].path",
      },
    });
    const key = sanitizeValue({ a: { b: 1, [MARKER]: 2 } }, policy);
    expect(key.ok ? "" : key.failure.reason).toBe("$.a.<key 2>");
  });

  it("names a key that is itself a credential by its position", () => {
    const held = { a: { [VENDOR]: [MARKER] } };
    const got = sanitizeValue(held, policy);
    expect(got.ok ? "" : got.failure.reason).toBe("$.a.<key 1>[0]");
    expect(forbiddenString(held, policy)).toBe("$.a.<key 1>[0]");
    expect(unsafeString(held, policy)).toBe("$.a.<key 1>");
  });

  it("gives one answer for keys that mask alike, whatever order they came in", () => {
    const other = ["other", "example.com"].join("@");
    const one = sanitizeValue({ [MAIL]: 1, [other]: 2 }, none);
    const two = sanitizeValue({ [other]: 2, [MAIL]: 1 }, none);
    expect(one).toEqual(two);
  });
});

describe("unsafeString", () => {
  it("passes ordinary data, a credential-like field name included", () => {
    const value = {
      max_tokens: 4000,
      case: "D",
      nested: [{ path: "plugin/a.ts", tokens: ["one", "two"] }, null, false],
    };
    expect(unsafeString(value, policy)).toBeNull();
  });

  const unsafe: [string, unknown, string][] = [
    [
      "an exact value in a value",
      { a: { b: ["x", `${MARKER}!`] } },
      "$.a.b[1]",
    ],
    ["an exact value in a key", { ok: 1, [MARKER]: 2 }, "$.<key 2>"],
    ["an exact value that is a number", { n: 90210451 }, "$.n"],
    ["a credential shape", ["password=hunter-22"], "$[0]"],
    ["an address", { a: MAIL }, "$.a"],
    ["an account identifier", `acct-${"0123456789abcdef"}`, "$"],
    ["a control character", { a: "x\u001b[2J" }, "$.a"],
    ["a carriage return", { a: "x\r\n" }, "$.a"],
    ["a value under a key too odd to repeat", { "a b": MAIL }, "$.<key 1>"],
    ["a value JSON would write through its own code", { f: () => "x" }, "$.f"],
    ["a value whose contents it cannot walk", { m: new Map() }, "$.m"],
  ];
  for (const [name, value, path] of unsafe)
    it(`names the place of ${name}`, () => {
      const numbers: SanitizePolicy = {
        version: 1,
        exact: [...policy.exact, "90210451"],
      };
      expect(unsafeString(value, numbers)).toBe(path);
    });

  it("refuses a value nested too deep to walk instead of failing on it", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 100_000; i++) deep = [deep];
    expect(unsafeString(deep, none)).toStartWith("$[0][0]");
  });
});

describe("policyDigest", () => {
  it("identifies the set of values, not their order or a repetition", () => {
    const one = policyDigest({ version: 1, exact: [HOME, MARKER] });
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(policyDigest({ version: 1, exact: [MARKER, HOME, HOME, ""] })).toBe(
      one,
    );
    expect(policyDigest({ version: 1, exact: [HOME] })).not.toBe(one);
  });

  it("is no plain hash of a value a reader could guess", () => {
    const digest = policyDigest({ version: 1, exact: [HOME] });
    const guess = (text: string) =>
      new Bun.CryptoHasher("sha256").update(text).digest("hex");
    for (const text of [
      HOME,
      JSON.stringify([HOME]),
      JSON.stringify({ exact: [HOME], version: 1 }),
      JSON.stringify({ exact: [HOME], rules: 2, version: 1 }),
    ])
      expect(digest).not.toBe(guess(text));
  });
});
