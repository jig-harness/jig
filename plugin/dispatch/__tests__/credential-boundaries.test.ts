import { describe, expect, test } from "bun:test";
import { maskCredentials } from "../../shared/credentials.ts";
import { createRedactor } from "../lib/runtime/process-spool.ts";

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
];

/** The words of `text` that hold a synthetic value. */
function secretWords(text: string): string[] {
  return text.match(/[a-z]+one/g) ?? [];
}

function expectNoSecret(out: string, text: string): void {
  for (const word of secretWords(text)) expect(out).not.toContain(word);
}

/** Lines of filler long enough to make the spool cut its stream around the case. */
const FILLER = `${"x".repeat(79)}\n`.repeat(600);

/** Feed `text` to a fresh spool redactor in chunks of `size` characters, and return all it wrote. */
function throughSpool(text: string, size: number): string {
  const redact = createRedactor();
  let out = "";
  for (let i = 0; i < text.length; i += size)
    out += redact(Buffer.from(text.slice(i, i + size))).toString("utf8");
  return out + redact(Buffer.alloc(0), true).toString("utf8");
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
