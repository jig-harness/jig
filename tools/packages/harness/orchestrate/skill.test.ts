import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../skill-argv.ts";
import { readArguments } from "../../../../packages/harness/src/shared/pickup/start-command.ts";
import { STATE_SECTIONS } from "../../../../packages/harness/src/skills/orchestrate/notebook.ts";

const directory = resolve(
  import.meta.dir,
  "../../../../plugin/skills/orchestrate",
);
const SKILL_PROGRAM = resolve(import.meta.dir, "../skill-program.ts");
const skill = readFileSync(join(directory, "SKILL.md"), "utf8");

describe("orchestrate's contract", () => {
  test("routes broad topics separately from the neighbouring skills", () => {
    const description = /^description: "(.*)"$/m.exec(skill)?.[1] ?? "";
    expect(description).toStartWith("A large, loosely bounded topic");
    expect(description.length).toBeLessThanOrEqual(512);
    for (const name of ["do-item", "decide", "explain", "operator"])
      expect(description).toContain(name);
  });

  test("keeps the validated procedure bounded, with a person owning decisions", () => {
    const steps = [...skill.matchAll(/^### (\d+)\. (.+)$/gm)];
    expect(steps.map((s) => Number(s[1]))).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );
    expect(skill).toContain(
      "never implements, edits repository files, commits, pushes or merges",
    );
    expect(skill).toContain("Hold decisions until every survey has returned");
    expect(skill).toContain("end the turn");
    expect(skill).toContain("never poll for review");
    expect(skill).toContain("stop and state the question");
    expect(skill).toContain("plain file outside the repository");
    expect(skill).toContain("re-measures");
  });

  test("suggests a handover at a pause and leaves one session acting", () => {
    const handover = /^### 15\. (.+)$([\s\S]*?)(?=^## |^### |(?![\s\S]))/m.exec(
      skill,
    );
    expect(handover?.[1]).toBe("Hand over before the context fills");
    const step = (handover?.[2] ?? "").replace(/\s+/g, " ");
    expect(step).toContain("natural pause");
    expect(step).toContain("suggest a handover to the person");
    for (const item of [
      "the current state",
      "each decision with its date",
      "what waits on the person",
      "the acts this session still owes",
      "the cautions learned",
      "a first act for the successor",
    ])
      expect(step).toContain(item);
    expect(step).toContain("points at the record");
    expect(step).toContain("give the person the exact command");
    expect(step).toContain(
      "Hand over only with their agreement, never silently",
    );
    expect(step).toContain("no delegated work about to return");
    expect(step).toContain("no question half-asked");
    expect(step).toContain("confirm the successor is alive");
    expect(step).toContain("If it is gone, start it again");
    expect(step).toContain("repeat this confirmation after every replacement");
    expect(step).toContain("keeps ownership but stays quiescent");
    expect(step).toContain("sends no commands, launches nothing");
    expect(step).toContain("Only once a successor is confirmed alive");
    expect(step).toContain("stops acting");
  });

  test("recovers mechanically only under the person's standing grant", () => {
    const pickup = /^### 11\. (.+)$([\s\S]*?)(?=^## |^### )/m.exec(skill);
    expect(pickup?.[1]).toBe("Pick up the state on every return");
    const step = (pickup?.[2] ?? "").replace(/\s+/g, " ");
    expect(step).toContain("**Mechanical recovery under a standing grant.**");
    for (const recovery of [
      "re-arming a drive",
      "**Release the claim**",
      "**Run it again**",
    ])
      expect(step).toContain(recovery);
    expect(step).toContain("given in this conversation");
    expect(step).toContain("Record it in the journal");
    expect(step).toContain("append `sent` and `next` to the journal");
    expect(step).toContain("no longer transient");
    expect(step).toContain("pickup or follow-up address already recovered");
    expect(step).toContain("when the need itself recommends it");
    expect(step).toContain("they are not mechanical");
    for (const gated of [
      "scope",
      "architecture",
      "a merge",
      "a change to policy or to a station's remit",
      "human-in-the-loop registry",
    ])
      expect(step).toContain(gated);
  });

  test("watches for capacity left idle while work waits", () => {
    const step = skill.replace(/\s+/g, " ");
    expect(step).toContain("**Watch for idle capacity.**");
    expect(step).toContain("`jig dispatch line --json`");
    expect(step).toContain("well below the slots available");
    for (const cause of [
      "held silently",
      "missing its type, priority or size",
      "a claim",
      "next wave blocked",
      "ready pool",
    ])
      expect(step).toContain(cause);
  });

  test("preserves the recovery limit across an interruption after send", () => {
    const step = (
      /^### 11\. (.+)$([\s\S]*?)(?=^## |^### )/m.exec(skill)?.[2] ?? ""
    ).replace(/\s+/g, " ");
    const reserve =
      "Before starting the operator session, append a pending recovery";
    const launch = "Start the operator session only after that append succeeds";
    expect(step).toContain(reserve);
    expect(step).toContain(launch);
    expect(step.indexOf(reserve)).toBeLessThan(step.indexOf(launch));
    expect(step).toContain("repository-qualified station address");
    expect(step).toContain(
      "Before every send, including another check in the same coordinator session",
    );
    expect(step).toContain("use the head only for a drive");
    expect(step).toContain("an unresolved pending entry counts as a recovery");
    expect(step).toContain(
      "after the send and before the result reached the journal",
    );
    expect(step).toContain("reconcile it using read-only evidence");
    expect(step).toContain("Silence or a missing receipt leaves it pending");
    expect(step).toContain("confirms that no write took place");
  });

  test("every sibling invocation resolves to an installed skill", () => {
    const commands = [...skill.matchAll(/`\/jig:([a-z-]+)`/g)];
    expect(commands.length).toBeGreaterThan(0);
    for (const [, name] of commands) {
      const target = readFileSync(
        resolve(directory, "..", name ?? "", "SKILL.md"),
        "utf8",
      );
      expect(target).toMatch(new RegExp(`^name: ${name}$`, "m"));
    }
  });

  test("names the notebook's place, its parts and when each is written", () => {
    const text = skill.replace(/\s+/g, " ");
    expect(text).toContain("`$JIG_HOME/orchestrate/<topic>/`");
    expect(text).toContain(
      "outside every repository's working tree and never committed",
    );
    expect(text).toContain("belongs to no agent's profile or memory facility");
    expect(text).toContain("rewritten whole at every change of state");
    expect(text).toContain("only ever appended to");
    expect(text).toContain("never in full at start");
    for (const name of STATE_SECTIONS)
      expect(skill).toContain(`\`## ${name}\``);
    for (const moment of [
      "**On start**",
      "**At natural pauses**",
      "**At handover**",
    ])
      expect(text).toContain(moment);
    expect(text).toContain("resume from it alone");
    expect(text).toContain("The topic alone points at the record");
  });

  const runtime = `\${CLAUDE_SKILL_DIR}/../../runtime`;
  const launch = `bun --no-env-file --config="${runtime}/bunfig.toml" "${runtime}/standalone-harness.ts" -- `;
  const script = (line: string) =>
    line.startsWith(launch) ? line.slice(launch.length) : "";

  test("every notebook command printed by the skill runs with its real CLI", () => {
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)];
    const lines = (blocks[0]?.[1] ?? "").trim().split("\n");
    const form =
      /^(skill orchestrate notebook) (open|state|journal|list)( "<topic>")?$/;
    expect(lines.map((l) => form.exec(script(l))?.[2])).toEqual([
      "open",
      "state",
      "journal",
      "list",
    ]);
    const jigHome = mkdtempSync(join(tmpdir(), "orchestrate-skill-"));
    const state = STATE_SECTIONS.map((name) => `## ${name}\n\nNone.\n`).join(
      "\n",
    );
    for (const line of lines) {
      const match = form.exec(script(line));
      const args = match?.[3] === undefined ? [] : ["skill test"];
      const result = Bun.spawnSync(
        [
          process.execPath,
          SKILL_PROGRAM,
          ...(match?.[1] ?? "").split(" "),
          match?.[2] ?? "",
          ...args,
        ],
        {
          env: { ...process.env, JIG_HOME: jigHome },
          stdin: new TextEncoder().encode(
            match?.[2] === "state" ? state : "An entry.",
          ),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, 0);
    }
  });

  test("the configuration command printed by the skill parses with its real CLI", () => {
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)];
    expect(blocks).toHaveLength(4);
    for (const [, block] of blocks.slice(1, 2)) {
      const line = (block ?? "").trim();
      const match = /^skill (\S+) (\S+) dispatch\.identity --json$/.exec(
        script(line),
      );
      expect(match, line).not.toBeNull();
      const result = Bun.spawnSync(
        [
          process.execPath,
          ...scriptArgv(match?.[1] ?? "", match?.[2] ?? ""),
          "dispatch.identity",
          "--json",
        ],
        { cwd: resolve(directory, "../../.."), env: process.env },
      );
      // An unset identity is a valid config read (exit 2), not a parse failure.
      expectSpawnExit(result, result.exitCode === 0 ? 0 : 2);
      expect(new TextDecoder().decode(result.stderr)).not.toContain("usage:");
    }
  });

  test("the way-finding command printed by the skill runs with its real CLI", () => {
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)];
    const line = (blocks[2]?.[1] ?? "").trim();
    const argv = (script(line).match(/"[^"]*"|\S+/g) ?? []).map((word) =>
      word.replaceAll('"', ""),
    );
    expect(argv.slice(0, 3)).toEqual(["skill", "orchestrate", "start-way"]);
    const result = Bun.spawnSync(
      [
        process.execPath,
        ...scriptArgv("orchestrate", "start-way"),
        "--repo",
        "example-org/example-repo",
        ...argv.slice(5),
      ],
      { env: { ...process.env, JIG_HUB_URL: undefined } },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(new TextDecoder().decode(result.stdout))).toEqual({
      way: "dispatcher",
      identity: "<identity>",
    });
  });

  test("the start command printed by the skill parses with its real arguments", async () => {
    const blocks = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)];
    const line = (blocks[3]?.[1] ?? "").trim();
    const argv = (line.match(/"[^"]*"|\S+/g) ?? []).map((word) =>
      word.replaceAll('"', ""),
    );
    const start = argv.indexOf("skill");
    expect(argv[start - 1], line).toMatch(
      /^\$\{CLAUDE_SKILL_DIR\}\/\.\.\/\.\.\/runtime\/standalone-harness\.ts$/,
    );
    expect(argv.slice(start, start + 4)).toEqual([
      "skill",
      "do-item",
      "tracker",
      "start",
    ]);
    const parsed = await readArguments(argv.slice(start + 4), async () => "");
    expect(parsed.supplied).toEqual(["<KEY>", "<KEY>"]);
  });
});
