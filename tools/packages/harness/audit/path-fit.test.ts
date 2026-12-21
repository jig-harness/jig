/**
 * `repository.icon` is read through the dispatcher's own contract: a
 * repository-relative SVG or PNG that exists as a regular file. A path the
 * reader would refuse is reported, not silently passed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  checkConfig,
  loadSchema,
} from "../../../../packages/harness/src/skills/audit/lib/schema.ts";
import { PR_INSTRUCTIONS_PATH_PATTERN } from "../../../../plugin/shared/drive/pr-policy.ts";
import {
  parsePrInstructionsPath,
  PR_GUIDANCE_MAX_BYTES,
} from "../../../../plugin/shared/drive/pr-templates.ts";
import { cleanEnv, runScript, scratchRepo } from "./helpers.ts";

const repos: string[] = [];
afterAll(() => {
  for (const r of repos) rmSync(r, { recursive: true, force: true });
});

interface Report {
  findings: { id: string; severity: string; message: string }[];
}

/** Run config-fit's fit check against a scratch repository holding `files`. */
function iconFit(files: Record<string, string>): Report {
  const dir = scratchRepo(files);
  repos.push(dir);
  const run = runScript(
    "config-fit.ts",
    ["--offline", "--json"],
    dir,
    cleanEnv(),
  );
  if (run.code === 2) throw new Error(run.err);
  return JSON.parse(run.out) as Report;
}

const ids = (report: Report, severity?: string) =>
  report.findings
    .filter((f) => !severity || f.severity === severity)
    .map((f) => f.id);

describe("the repository icon path", () => {
  test("repository.icon holds to the reader's path contract", () => {
    const icon = (value: string, files: Record<string, string> = {}) =>
      iconFit({
        ".config/jig.yaml": `repository:\n  icon: ${value}\n`,
        ...files,
      });
    // The dispatcher reads a repository-relative SVG or PNG file: an
    // absolute path, a parent segment or another suffix is refused outright.
    for (const bad of ["/abs/mark.svg", "brand/../brand/mark.svg", "m.jpg"])
      expect(ids(icon(bad), "error")).toContain("type:repository.icon");
    // A path that exists but is not a regular file is reported, not passed.
    const directory = icon("brand/mark.svg", { "brand/mark.svg/keep": "x" });
    expect(ids(directory, "error")).not.toContain("type:repository.icon");
    const notAFile = directory.findings.find(
      (f) => f.id === "derivation:repository.icon",
    );
    expect(notAFile?.severity).toBe("warning");
    expect(notAFile?.message).toContain("is not a regular file");
    // A valid, existing SVG path passes both checks.
    const valid = icon("favicon.svg", {
      "favicon.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>',
    });
    expect(valid.findings.map((f) => f.id)).not.toContain(
      "derivation:repository.icon",
    );
    expect(valid.findings.map((f) => f.id)).not.toContain(
      "type:repository.icon",
    );
  });

  test("pull_requests.instructions holds to its repository-relative file path contract", () => {
    const instructions = (value: string, files: Record<string, string> = {}) =>
      iconFit({
        ".config/jig.yaml": `pull_requests:\n  instructions: ${value}\n`,
        ...files,
      });
    for (const bad of [
      "/abs/pr.md",
      "../outside.md",
      "docs/../pr.md",
      "~/pr.md",
      "docs/",
    ])
      expect(ids(instructions(bad), "error")).toContain(
        "type:pull_requests.instructions",
      );
    const directory = instructions("docs/pr.md", { "docs/pr.md/keep": "x" });
    expect(ids(directory, "error")).not.toContain(
      "type:pull_requests.instructions",
    );
    const notAFile = directory.findings.find(
      (f) => f.id === "derivation:pull_requests.instructions",
    );
    expect(notAFile?.severity).toBe("warning");
    expect(notAFile?.message).toContain("is not a regular file");
    const missing = instructions("docs/missing.md");
    expect(ids(missing, "warning")).toContain(
      "derivation:pull_requests.instructions",
    );
    const oversized = instructions("docs/big.md", {
      "docs/big.md": "x".repeat(PR_GUIDANCE_MAX_BYTES + 1),
    });
    const tooBig = oversized.findings.find(
      (f) => f.id === "derivation:pull_requests.instructions",
    );
    expect(tooBig?.severity).toBe("warning");
    expect(tooBig?.message).toContain("exceeds");
    const valid = instructions("docs/pr-instructions.md", {
      "docs/pr-instructions.md": "Write a concise summary.\n",
    });
    expect(valid.findings.map((f) => f.id)).not.toContain(
      "derivation:pull_requests.instructions",
    );
    expect(valid.findings.map((f) => f.id)).not.toContain(
      "type:pull_requests.instructions",
    );
  });

  test("pull_requests.instructions schema matches the runtime path parser on all edge cases", () => {
    const schema = loadSchema();
    expect(
      schema.fields.find((f) => f.path === "pull_requests.instructions"),
    ).toMatchObject({
      type: "path",
      exists: "expected",
      file: true,
      pattern: PR_INSTRUCTIONS_PATH_PATTERN,
      repository_only: true,
      read_by: ["do-item", "dispatch"],
    });
    for (const value of [
      "docs/pr-instructions.md",
      "./docs/pr-instructions.md",
      ".github/pr-guide.md",
      " /abs/pr.md",
      "\\abs\\pr.md",
      "\tdocs/pr.md",
      "docs/pr.md ",
      "docs/pr.md\u0085",
      "../outside.md",
      "docs/../pr.md",
      "~/pr.md",
      "C:/pr.md",
      "docs/",
      ".",
      "",
    ]) {
      const schemaOk =
        checkConfig({ pull_requests: { instructions: value } }, schema)
          .length === 0;
      const runtimeOk = parsePrInstructionsPath(value).ok;
      expect([value, schemaOk]).toEqual([value, runtimeOk]);
    }
  });
});
