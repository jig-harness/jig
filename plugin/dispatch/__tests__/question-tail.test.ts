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

test("reads a question from an OpenCode text event longer than the retained line", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    type: "text",
    sessionID: "ses_0123456789abcdef",
    part: {
      type: "text",
      text: `Done.\nQuestion: merge "now"?\n${"detail ".repeat(20_000)}`,
    },
  });
  expect(line.length).toBeGreaterThan(64 * 1024);
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe('Question: merge "now"?');
});

test("reads a question from the retained prefix of an overlong text value", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    type: "text",
    part: { text: `Question: continue?\n${"detail ".repeat(20_000)}` },
  });
  expect(line.length).toBeGreaterThan(64 * 1024);
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe("Question: continue?");
});

test("reads a question from an overlong text event whose type is not first", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    sessionID: "ses_0123456789abcdef",
    type: "text",
    part: { text: `Question: continue?\n${"detail ".repeat(20_000)}` },
  });
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe("Question: continue?");
});

test("does not mistake nested metadata text for event text", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    type: "text",
    metadata: { text: "Question: wrong?" },
    part: { text: `Question: correct?\n${"detail ".repeat(20_000)}` },
  });
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe("Question: correct?");
});

test("does not read a question from an overlong event that is not text", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    type: "tool_use",
    part: { text: `Question: from a tool?\n${"x".repeat(70_000)}` },
  });
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe("");
});

test("leaves out the line an overlong OpenCode text event is cut in", () => {
  const tail = new QuestionTail("Question:", 40);
  const line = JSON.stringify({
    type: "text",
    part: { text: `Question: first?\nQuestion: ${"y".repeat(70_000)}` },
  });
  tail.write(Buffer.from(`${line}\n`));
  tail.end();
  expect(tail.question).toBe("Question: first?");
});
