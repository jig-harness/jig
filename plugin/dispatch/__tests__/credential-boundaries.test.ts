import { describe, expect, test } from "bun:test";
import {
  maskCredentials,
  openSecretScope,
  rememberSecret,
} from "../../shared/credentials.ts";
import { TRUNCATED_LINE } from "../../shared/machine-file/sink-markers.ts";
import {
  createDiagnosticRedactor,
  createRedactor,
} from "../lib/runtime/process-spool.ts";

const MARK = "[redacted]";

/** Each case: text whose synthetic values are the words ending in `one`, none of which may survive. */
const LEAK_CLASSES: { name: string; text: string }[] = [
  {
    name: "an unclosed quote before a quoted assignment on the next line",
    text: 'password="alphaone\npassword="bravoone charlieone"',
  },
  {
    name: "a backslash-newline continuation of a bare value",
    text: "password=deltaone\\\nechoone",
  },
  {
    name: "a backslash-newline continuation of a quoted segment after a bare prefix",
    text: 'password=foxone"golfone\\\nhotelone"',
  },
  {
    name: "a bare prefix followed by a multi-line quoted segment",
    text: 'password=indiaone"julietone\nkiloone"',
  },
  {
    name: "an unclosed quote before a quoted assignment on the same line",
    text: 'password="limaone token="mikeone novemberone"',
  },
  {
    name: "an assignment inside a closed quote",
    text: 'password="oscarone token=papaone quebecone"',
  },
  {
    name: "an unclosed quote before an assignment whose value is already masked",
    text: 'password="romeoone token=<redacted> sierraone"',
  },
  {
    name: "a stray enclosing quote followed by punctuation",
    text: 'prefix " password=alphaone"/bravoone',
  },
  {
    name: "an escaped line continuation beyond the saved bracket prefix",
    text: `password=${"[".repeat(64)}\\\ncharlieone`,
  },
];

// Exercise the continuation after a quoted segment with either quote style.
// The final fragment belongs to the same value after punctuation and an escape.
for (const quote of ["'", '"']) {
  for (const punctuation of ["/", "="]) {
    LEAK_CLASSES.push({
      name: `a ${quote} quoted segment followed by ${punctuation} and a continued line`,
      text: `password=${quote}alphaone${quote}${punctuation}bravoone\\\ncharlieone`,
    });

    for (const depth of [1, 64, 65]) {
      LEAK_CLASSES.push({
        name: `a ${quote} quoted segment followed by ${punctuation} and a continued line at depth ${depth}`,
        text: `password=${"[".repeat(depth)}${quote}alphaone${quote}${punctuation}bravoone\\\ncharlieone${"]".repeat(depth)}`,
      });
    }
  }
}

/** The words of `text` that hold a synthetic value. */
function secretWords(text: string): string[] {
  return text.match(/[a-z]+one/g) ?? [];
}

function expectNoSecret(out: string, text: string): void {
  for (const word of secretWords(text)) {
    expect(out).not.toContain(word);
    // A masker that clips only the last character still leaks a recognizable value.
    expect(out).not.toContain(word.slice(0, -1));
  }
}

/** Lines of filler long enough to make the spool cut its stream around the case. */
const FILLER = `${"x".repeat(79)}\n`.repeat(600);

/** Feed `chunks` to a fresh spool redactor, and return all it wrote. */
function writeChunks(chunks: string[]): string {
  const redact = createRedactor();
  let out = "";
  for (const chunk of chunks)
    out += redact(Buffer.from(chunk)).toString("utf8");
  return out + redact(Buffer.alloc(0), true).toString("utf8");
}

/** Feed `text` to a fresh spool redactor in chunks of `size` characters, and return all it wrote. */
function throughSpool(text: string, size: number): string {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size)
    chunks.push(text.slice(i, i + size));
  return writeChunks(chunks);
}

describe("credential value boundaries", () => {
  for (const { name, text } of LEAK_CLASSES) {
    test(`${name}: no fragment survives the masker`, () => {
      expectNoSecret(maskCredentials(text, MARK), text);
      expectNoSecret(maskCredentials(`${text}\nafter`, MARK), text);
    });

    test(`${name}: no fragment survives the process spool, and it agrees with the masker`, () => {
      const stream = `${FILLER}${text}\n${FILLER}after\n`;
      for (const size of [997, 4096, 70_000]) {
        const out = throughSpool(stream, size);
        expectNoSecret(out, text);
        expect(out).toBe(maskCredentials(stream, MARK));
      }
    });

    test(`${name}: a chunk boundary anywhere inside it changes nothing`, () => {
      const stream = `${FILLER}${text}\n${FILLER}after\n`;
      const want = maskCredentials(stream, MARK);
      for (let at = 0; at <= text.length; at++) {
        const redact = createRedactor();
        const cut = FILLER.length + at;
        const out =
          redact(Buffer.from(stream.slice(0, cut))).toString("utf8") +
          redact(Buffer.from(stream.slice(cut))).toString("utf8") +
          redact(Buffer.alloc(0), true).toString("utf8");
        expect(out).toBe(want);
      }
    });
  }
});

describe("diagnostic redaction boundaries", () => {
  test("an omitted credential key redacts its whole assignment", () => {
    const omitted = "token";
    const secret = "opaque-secret";
    const input = `${omitted}=${secret}\n`;
    for (let at = 0; at <= input.length; at++) {
      const redact = createDiagnosticRedactor([omitted]);
      const output = redact(input.slice(0, at)) + redact(input.slice(at), true);
      expect(output).toBe("[redacted]\n");
      expect(output).not.toContain(secret);
    }
  });

  test("omits an environment value that contains a credential-shaped substring", () => {
    const secret = "private-prefix token=abc private-suffix";
    const input = `before ${secret} after\n`;
    for (let at = 0; at <= input.length; at++) {
      const redact = createDiagnosticRedactor([secret]);
      const output = redact(input.slice(0, at)) + redact(input.slice(at), true);
      expect(output).toBe("before [redacted] after\n");
      expect(output).not.toContain("private-prefix");
      expect(output).not.toContain("private-suffix");
    }
  });

  test("finds overlapping credential and omission ranges in the original stream", () => {
    const omitted = "abc private-suffix";
    const input = `token=${omitted}\n`;
    for (let at = 0; at <= input.length; at++) {
      const redact = createDiagnosticRedactor([omitted]);
      const output = redact(input.slice(0, at)) + redact(input.slice(at), true);
      expect(output).toBe("[redacted]\n");
      expect(output).not.toContain("private-suffix");
    }
  });
});

describe("diagnostic redaction ranges", () => {
  test("an omission that ends a credential key does not unmask its value", () => {
    const input = "token=opaque-secret\n";
    for (let at = 0; at <= input.length; at++) {
      const redact = createDiagnosticRedactor(["token="]);
      const output = redact(input.slice(0, at)) + redact(input.slice(at), true);
      expect(output).not.toContain("opaque-secret");
    }
  });

  test("an omission inside a remembered secret does not unmask its rest", () => {
    const release = openSecretScope("diagnostic-redaction-test");
    try {
      rememberSecret("prefix-opaque-secret");
      const input = "saw prefix-opaque-secret here\n";
      for (let at = 0; at <= input.length; at++) {
        const redact = createDiagnosticRedactor(["prefix-"]);
        const output =
          redact(input.slice(0, at)) + redact(input.slice(at), true);
        expect(output).not.toContain("opaque-secret");
      }
    } finally {
      release();
    }
  });

  test("retains a remembered secret across a streaming newline beyond the default reserve", () => {
    const release = openSecretScope("long-diagnostic-secret");
    try {
      const secret = `${"a".repeat(40 * 1024)}\n${"b".repeat(40 * 1024)}`;
      rememberSecret(secret);
      const redact = createDiagnosticRedactor([]);
      const first = secret.slice(0, 72 * 1024);
      expect(redact(first)).toBe("");
      const output = redact(secret.slice(first.length), true);
      expect(output).not.toContain("a".repeat(64));
      expect(output).not.toContain("b".repeat(64));
      expect(output).toBe("[redacted]");
    } finally {
      release();
    }
  });

  test("emits redacted output before the stream ends", () => {
    const redact = createDiagnosticRedactor(["omitted-value"]);
    const line = "fatal: omitted-value token=abc123 trailing words\n";
    let early = "";
    for (let i = 0; i < 4000; i++) early += redact(line);
    expect(early.length).toBeGreaterThan(line.length * 2000);
    expect(early).not.toContain("omitted-value");
    expect(early).not.toContain("abc123");
    const rest = redact("", true);
    expect((early + rest).split("\n").length - 1).toBe(4000);
  });

  test("drops an oversized line without holding it", () => {
    const redact = createDiagnosticRedactor([]);
    let early = "";
    for (let i = 0; i < 100; i++) early += redact("x".repeat(4096));
    expect(early).toBe(TRUNCATED_LINE);
    expect(redact("later\n") + redact("", true)).toBe("");
  });
});

describe("ambiguous credential boundaries", () => {
  test("an unclosed quote keeps the next assignment's key readable", () => {
    expect(
      maskCredentials(
        'password="alphaone\npassword="bravoone charlieone"',
        MARK,
      ),
    ).toBe(`password=${MARK}\npassword=${MARK}`);
    expect(
      maskCredentials('password="oscarone token=papaone quebecone" rest', MARK),
    ).toBe(`password=${MARK} token=${MARK} rest`);
  });

  test("the delimiters enclosing a masked nested value survive", () => {
    expect(maskCredentials('[{password="xrayone"}]', MARK)).toBe(
      `[{password=${MARK}}]`,
    );
    expect(maskCredentials('{items:[{token="yankeeone"}],ok:1}', MARK)).toBe(
      `{items:[{token=${MARK}}],ok:1}`,
    );
    expect(maskCredentials('{"a":[{"password":"zuluone"}]}', MARK)).toBe(
      `{"a":[{"password": "${MARK}"}]}`,
    );
    const stream = `${FILLER}[{password="xrayone"}]\n${FILLER}`;
    const out = throughSpool(stream, 4096);
    expect(out).toContain(`[{password=${MARK}}]`);
    expect(out).not.toContain("xrayone");
  });

  test("an unclosed quote at the end of the text masks the rest, and the spool holds it", () => {
    expect(maskCredentials('password="alphaone\nbravoone', MARK)).toBe(
      `password=${MARK}`,
    );
    const out = throughSpool(`${FILLER}password="alphaone\nbravoone\n`, 4096);
    expectNoSecret(out, "alphaone bravoone");
  });
});

describe("keys glued to a value", () => {
  test.each([
    ["after a backslash-newline", "PASSWORD=foo\\\nAPI_KEY: alphaone"],
    ["after a backslash-newline, quoted", 'password=\\\n"token": "alphaone"'],
    ["at the start of the value, quoted", 'password="token": alphaone'],
    [
      "at the start of the value, single-quoted",
      "password='api_key'= alphaone",
    ],
    ["after a separator", 'token=;"password": "alphaone"'],
    ["inside a quote", 'password="a,token="bravoone alphaone"'],
    ["quoted, after a name character", 'password=abc"token": "alphaone"'],
    ["single-quoted, after a name character", "api_key=x'secret'= alphaone"],
    ["inside a quoted value", 'password="hunter2token=alphaone"'],
    ["after a separator, inside a value", "password=abc;secret:alphaone"],
    [
      "across a backslash-newline inside a string",
      'echo "start \\\napi_key=ghp_"token": \n alphaone',
    ],
  ])("%s: the glued assignment's value is masked", (_, text) => {
    expectNoSecret(maskCredentials(text, MARK), text);
    expectNoSecret(throughSpool(`${FILLER}${text}\n${FILLER}`, 4096), text);
  });
});

describe("an oversized line dropped by the spool", () => {
  const long = "a".repeat(70_000);
  test.each([
    ["a value not started yet", [`${long} token:`, "\n  alphaone\nafter\n"]],
    [
      "a separator and whitespace",
      [`${long} password= `, "\nalphaone\nafter\n"],
    ],
    ["a quoted key", [`${long} "api_key":`, "\nalphaone\nafter\n"]],
    ["a key cut mid-word", [`${long} pass`, "word:\nalphaone\nafter\n"]],
    [
      "a quoted value after a key cut mid-word",
      [`${long} pass`, 'word="abc\nalphaone"\nafter\n'],
    ],
    ["a scheme cut mid-word", [`${long} Bea`, "rer\nalphaonexx\nafter\n"]],
    [
      "an escaped line break after a key cut mid-word",
      [`${long} to`, "ken=abc\\\nalphaone\nafter\n"],
    ],
    [
      "an assignment inside an open quote",
      [`${long} password="a token=`, '\nalphaone x"\nafter\n'],
    ],
    [
      "a masked value at the end",
      ["token:", "\n".repeat(40_000), "[redacted]", "alphaone\nafter\n"],
    ],
  ])("%s: what follows it stays masked", (_, chunks) => {
    const out = writeChunks(chunks as string[]);
    expect(out).not.toContain("alphaone");
    expect(out).toContain("after");
  });
});

describe("ordinary output around a credential", () => {
  test.each([
    [
      'echo "token=$TOKEN"\nline two\nline "three"\nend',
      'echo "token=[redacted]"\nline two\nline "three"\nend',
    ],
    [
      'run --env "API_KEY=%API_KEY%" image\nok "a" b',
      'run --env "API_KEY=[redacted]" image\nok "a" b',
    ],
    [
      "it's fine: password=alphaone's\nnext line",
      "it's fine: password=[redacted]\nnext line",
    ],
    [
      '{"msg":"set token=alphaone","level":"info"}\n{"msg":"ok"}',
      '{"msg":"set token=[redacted]","level":"info"}\n{"msg":"ok"}',
    ],
  ])("%j keeps the lines after the value", (text, want) => {
    expect(maskCredentials(text, MARK)).toBe(want);
    const stream = `${FILLER}${text}\n${FILLER}`;
    expect(throughSpool(stream, 4096)).toBe(maskCredentials(stream, MARK));
  });
});

describe("values that only look like keys", () => {
  test.each([
    ["password=secret:alphaone", "password=[redacted]"],
    ["password=MyPassword=alphaone", "password=[redacted]"],
    ["TOKEN=prod-api-key:alphaone", "TOKEN=[redacted]"],
    ['"TOKEN=abc"alphaone', '"TOKEN=[redacted]'],
    ['"password=a""alphaone"', '"password=[redacted]"'],
    ["'password=it''alphaone'", "'password=[redacted]'"],
    [
      'size 5" disk password=hunter"alphaone more"',
      'size 5" disk password=[redacted]',
    ],
  ])("%j masks the whole value", (text, want) => {
    expect(maskCredentials(text, MARK)).toBe(want);
  });

  test.each([
    ["password=[prefix\\\nalphaone]", "alphaone"],
    ['password=[a "b c" alphaone]', "alphaone"],
    ['log " status password=abc"=alphaone', "alphaone"],
  ])("%j leaves no part of the value in clear", (text, secret) => {
    expect(maskCredentials(text, MARK)).not.toContain(secret);
  });

  test("a glued quote that closes past the span masks through its close", () => {
    const text = `password=prefix"first\n${"x".repeat(5000)}alphaone"`;
    expect(maskCredentials(text, MARK)).not.toContain("alphaone");
  });

  test("a glued quote closed in a later chunk never lets its value escape the spool", () => {
    const text = `password=prefix"first\n${"ordinary line\n".repeat(3000)}secretone"`;
    const out = writeChunks([
      text.slice(0, text.indexOf("secretone")),
      text.slice(text.indexOf("secretone")),
    ]);
    expect(out).toBe(maskCredentials(text, MARK));
    expect(out).not.toContain("secretone");
  });

  test("a deeply nested open bracket keeps a short stand-in", () => {
    const out = throughSpool(
      `password=${"[".repeat(300_000)}alphaone\nafter\n`,
      4096,
    );
    expect(out).not.toContain("alphaone");
  });

  test("a dropped bracketed value retains depth beyond its stand-in", () => {
    const text = `password=${"[".repeat(65)}${"x".repeat(70_000)}`;
    const tail = `${"]".repeat(64)} \\\nsecretone\nafter\n`;
    const out = writeChunks([text, tail]);
    expect(out).toContain(TRUNCATED_LINE);
    expect(out).not.toContain("secretone");
    expect(out).toContain("after");
  });

  test("repeated drops retain bracket depth through an overlapping scheme", () => {
    const opening = `password=${"[".repeat(65)}${"x".repeat(70_000)}`;
    const middle = `${"x".repeat(70_000)} Bearer `;
    const tail = `${"]".repeat(64)} \\\nsecretone\nafter\n`;
    const out = writeChunks([opening, middle, tail]);
    expect(out).toContain(TRUNCATED_LINE);
    expect(out).not.toContain("secretone");
    expect(out).toContain("after");
  });

  test("a long glued quote that never closes is dropped rather than released", () => {
    const log = `note: password=alphaone's value\n${"ordinary line\n".repeat(6000)}`;
    const out = throughSpool(log, 4096);
    expect(out).toContain("[redacted: oversized line dropped]");
    expect(out).not.toContain("alphaone");
  });

  test("a scheme open inside an open value survives a dropped line", () => {
    const out = writeChunks([
      `${"a".repeat(70_000)} token=[Bearer `,
      "\nalphaonexx\nafter\n",
    ]);
    expect(out).not.toContain("alphaone");
    expect(out).toContain("after");
  });
});

describe("a glued key whose value is the next line's assignment", () => {
  test.each([
    'token=abc;password=\n"api_key": "alphaone"',
    "user=x,token=;password=\napi_key: alphaone",
    "token=abc;password=\napi_key = alphaone",
    "password=xx\\\napi_key =MyPassword=alphaone",
    "token=a;api_key =secret:alphaone",
  ])("%j masks the next assignment's value", (text) => {
    expectNoSecret(maskCredentials(text, MARK), text);
    expectNoSecret(throughSpool(`${FILLER}${text}\n${FILLER}`, 4096), text);
  });

  test.each([
    ["glued bare keys", "token=a;".repeat(80_000)],
    ["a chain of glued keys", "token=".repeat(80_000)],
    ["glued keys inside a quote", `password="${"a;token=b".repeat(60_000)}"`],
  ])("%s on one long line are read in one pass", (_, text) => {
    const started = performance.now();
    maskCredentials(text, MARK);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
