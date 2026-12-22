/**
 * A repository arm's check command the tests run through the shell: one Bun
 * program for every behaviour, so a fixture needs no shell syntax and runs
 * the same on every platform's interpreter.
 *
 * Usage: bun check-fixture.ts <mode>
 *
 * In mode `mise` it first does what a mise shim does: it refuses to run
 * under a `mise.toml` or `.mise.toml` in its directory, or in each directory
 * named after the mode, or a parent of either, that the trusted paths do not
 * cover: `MISE_TRUSTED_CONFIG_PATHS` when set, which replaces the global
 * configuration's, else `FIXTURE_MISE_GLOBAL_TRUST`, which stands for it.
 */
import { existsSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
const TOKENS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "JIRA_API_TOKEN",
  "LINEAR_API_KEY",
];

const mode = process.argv[2];
if (mode === "mise")
  for (const dir of [process.cwd(), ...process.argv.slice(3)])
    refuseUntrustedMise(dir);
if (mode === "hang") await Bun.sleep(2_000_000);
if (mode === "fail") {
  console.error("the ledger could not be opened");
  process.exit(4);
}
if (mode === "garbage") {
  console.log("all good");
  process.exit(0);
}
if (mode === "nothing") {
  console.log(JSON.stringify({ verdict: "not-owed", evidence: "nothing found" }));
  process.exit(0);
}
const facts = JSON.parse(await Bun.stdin.text()) as {
  pr: number;
  changedFiles: string[];
};
const seen = TOKENS.filter((name) => process.env[name] !== undefined);
console.log(
  JSON.stringify({
    verdict: "owed",
    items: ["the ledger's entry for the export"],
    evidence: `PR ${facts.pr} changed ${facts.changedFiles.join(", ")}; tokens: ${seen.join(", ") || "none"}`,
  }),
);

function refuseUntrustedMise(from: string): void {
  const trusted = (
    process.env.MISE_TRUSTED_CONFIG_PATHS ??
    process.env.FIXTURE_MISE_GLOBAL_TRUST ??
    ""
  )
    .split(delimiter)
    .filter((path) => path !== "");
  for (let dir = realpathSync(from); ; dir = dirname(dir)) {
    for (const name of ["mise.toml", ".mise.toml"]) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      if (trusted.some((path) => file.startsWith(`${path}${sep}`))) return;
      console.error(`mise ERROR Config file ${file} is not trusted.`);
      process.exit(1);
    }
    if (dirname(dir) === dir) return;
  }
}
