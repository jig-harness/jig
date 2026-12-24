import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { installFrom } from "./install.ts";

const README = readFileSync(
  join(import.meta.dir, "../../../plugin/README.md"),
  "utf8",
);

test("reads the install commands and the agent's prompt from the plugin's README", () => {
  const { claude, codex, prompt } = installFrom(README);
  expect(claude).toMatch(/^claude plugin install jig --marketplace \S+$/);
  expect(codex.split("\n")).toHaveLength(2);
  expect(codex).toContain("codex plugin add jig@jig");
  expect(prompt).toContain("audit it");
});

test("refuses a README without a command the page shows", () => {
  expect(() =>
    installFrom("# T\n\n## Install the plugin\n\n```sh\nbun x\n```\n"),
  ).toThrow('no code block starts "claude plugin install"');
});
