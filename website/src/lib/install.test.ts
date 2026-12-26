import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { breakable, installFrom } from "./install.ts";

const README = readFileSync(
  join(import.meta.dir, "../../../plugin/README.md"),
  "utf8",
);

test("reads the install commands and the agent's prompt from the plugin's README", () => {
  const { claude, claudeFrom, codex, prompt } = installFrom(README);
  expect(claude).toMatch(/^claude plugin install jig --marketplace \S+$/);
  expect(README).toContain(`Claude Code ${claudeFrom} or later`);
  expect(codex.split("\n")).toHaveLength(2);
  expect(codex).toContain("codex plugin add jig@jig");
  expect(prompt).toContain("audit it");
});

test("refuses a README without a command the page shows", () => {
  expect(() =>
    installFrom(README.replaceAll("claude plugin install jig --", "bun x --")),
  ).toThrow('no code block starts "claude plugin install"');
  expect(() =>
    installFrom(README.replace(/Claude Code older than/, "An early Claude")),
  ).toThrow("older than");
});

test("breaks a command only between words and after a part of an address", () => {
  const { claude, codex } = installFrom(README);
  for (const command of [claude, codex, "/jig:audit", "a // b"])
    expect(breakable(command).join("")).toBe(command);
  expect(breakable("get --from https://host.org/team/jig.git#stable")).toEqual([
    "get",
    " ",
    "--from",
    " ",
    "https://host.org/",
    "team/",
    "jig.git#stable",
  ]);
  expect(breakable("/jig:audit")).toEqual(["/jig:audit"]);
});
