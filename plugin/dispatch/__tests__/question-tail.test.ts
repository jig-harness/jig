import { expect, test } from "bun:test";
import { QuestionTail } from "../lib/question-tail.ts";

test("keeps the last question, decoding a character split across chunks", () => {
  const tail = new QuestionTail("Question:", 20);
  const bytes = Buffer.from("noise\nQuestion: é?\nmore\n");
  const cut = bytes.indexOf(0xc3) + 1;
  tail.write(bytes.subarray(0, cut));
  tail.write(bytes.subarray(cut));
  tail.end();
  expect(tail.question).toBe("Question: é?");
});

test("closes an unterminated last line and caps its length", () => {
  const tail = new QuestionTail("Question:", 5);
  tail.write(Buffer.from("Question: abcdefghij"));
  tail.end();
  expect(tail.question).toBe("Question: abcd");
});

test("ignores a bare prefix", () => {
  const tail = new QuestionTail("Question:", 20);
  tail.write(Buffer.from("Question:\n"));
  tail.end();
  expect(tail.question).toBe("");
});

test("reads a question from an OpenCode text event", () => {
  const tail = new QuestionTail("Question:", 80);
  tail.write(
    Buffer.from(
      JSON.stringify({ type: "text", part: { text: "Question: continue?" } }) +
        "\n",
    ),
  );
  tail.end();
  expect(tail.question).toBe("Question: continue?");
});

test("reads the last question from a complete, long OpenCode text event", () => {
  const tail = new QuestionTail("Question:", 20);
  tail.write(
    Buffer.from(
      JSON.stringify({
        type: "text",
        metadata: "x".repeat(200),
        part: {
          text: `Explanation\nQuestion: first?\nQuestion: ${"continue ".repeat(10)}?`,
        },
      }) + "\n",
    ),
  );
  tail.end();
  expect(tail.question).toBe("Question: continue continue c");
});

test("redacts a secret restored while decoding an OpenCode event", () => {
  const secret = 'token "quoted\\value"';
  const tail = new QuestionTail("Question:", 80, [secret]);
  tail.write(
    Buffer.from(
      `${JSON.stringify({ type: "text", text: `Question: ${secret}` })}\n`,
    ),
  );
  tail.end();
  expect(tail.question).toBe("Question: <redacted>");
});
