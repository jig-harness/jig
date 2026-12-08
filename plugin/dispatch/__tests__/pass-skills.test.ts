/**
 * dispatch: a Claude Code pass names its skill as a slash command (`claude -p
 * "/jig:<skill> ..."`), and Claude Code refuses that prompt for a skill whose
 * frontmatter sets `user-invocable: false`, ending the pass before it reads
 * anything. Every plugin skill a pass starts must leave the setting off.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LaunchRecord } from "../lib/launches.ts";
import { pickupPassArgv } from "../lib/session.ts";

const SKILLS = join(import.meta.dir, "../../skills");

const record = {
  id: "20261110T000000Z-00000000",
  token: "0".repeat(32),
  action: "steward",
  repo: "owner/repo",
  pr: null,
  item: "#1",
  vendor: "claude",
  model: null,
  effort: null,
  sessionId: null,
} as unknown as LaunchRecord;

/** The plugin skill a Claude pass's prompt opens with. */
function skillOf(argv: string[]): string {
  const prompt = argv.at(-1) ?? "";
  const skill = /^\/jig:(\S+)/m.exec(prompt)?.[1];
  if (skill === undefined) throw new Error(`no /jig: skill in ${prompt}`);
  return skill;
}

/** The parsed frontmatter of a plugin skill's SKILL.md; fails when it cannot be read. */
function frontmatter(skill: string): Record<string, unknown> {
  const text = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (block === undefined) throw new Error(`no frontmatter in ${skill}`);
  const parsed: unknown = Bun.YAML.parse(block);
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`frontmatter of ${skill} is not a mapping`);
  }
  return parsed as Record<string, unknown>;
}

describe("a fixed served batch's prompt", () => {
  it("uses a batch stage model while leaving a legacy batch's route unapplied", () => {
    const batch = {
      ...record,
      batchItems: [{ key: "#1", person: "someone" }],
      model: "sonnet",
    };
    expect(pickupPassArgv(batch, [])).not.toContain("--model");
    const argv = pickupPassArgv({ ...batch, batchStageRoute: true }, []);
    expect(argv).toContain("--model");
    expect(argv[argv.indexOf("--model") + 1]).toBe("sonnet");
  });

  const prompt =
    pickupPassArgv(
      {
        ...record,
        servedPerson: "someone",
        batchItems: [
          { key: "#1", person: "someone" },
          {
            key: "#2",
            person: "someone",
            ancestor: "#8",
            ancestors: ["#8", "#9"],
          },
        ],
      },
      [],
    ).at(-1) ?? "";

  it("names each member's claim ancestor and leaves the hold chain out", () => {
    expect(prompt).toContain(
      '[{"key":"#1","person":"someone"},{"key":"#2","person":"someone","ancestor":"#8"}]',
    );
    expect(prompt).not.toContain("#9");
  });

  it("reads the members through the proposal's fixed mode", () => {
    expect(prompt).toContain("--fixed '#1,#2'");
  });

  it("claims the anchor only when the proposal keeps it", () => {
    expect(prompt).toContain("If the proposal keeps #1, claim it using");
    expect(prompt).not.toContain("Claim this served assignment");
  });

  it("settles a member's size without a question", () => {
    expect(prompt).toContain("Ask no question about a member's size");
  });

  it("passes the default branch's missing-priority policy the tick read, hold when the record has none", () => {
    expect(prompt).toContain("--fixed '#1,#2' --missing-priority hold:");
    expect(prompt).toContain("never the workspace's own configuration");
    const started =
      pickupPassArgv(
        {
          ...record,
          batchItems: [{ key: "#1", person: "someone" }],
          missingPriority: "start",
        },
        [],
      ).at(-1) ?? "";
    expect(started).toContain("--fixed '#1' --missing-priority start:");
  });

  it("works alone the member the proposal names when fewer than two stay", () => {
    expect(prompt).toContain(
      "claim and work alone the member the proposal names to work alone",
    );
    expect(prompt).toContain("claim none and record those refusals");
  });
});

describe("a solo pickup's prompt", () => {
  it("suggests no batch and asks nothing about one", () => {
    const prompt = pickupPassArgv(record, []).at(-1) ?? "";
    expect(prompt).toContain("suggest no batch");
  });
});

describe("skills a dispatched Claude pass starts", () => {
  for (const [name, argv] of [
    ["pickup", pickupPassArgv(record, [])],
    [
      "batch pickup",
      pickupPassArgv(
        { ...record, batchItems: [{ key: "#1", person: "someone" }] },
        [],
      ),
    ],
  ] as const) {
    it(`${name}: the skill accepts a slash-command prompt`, () => {
      expect(frontmatter(skillOf(argv))["user-invocable"]).not.toBe(false);
    });
  }
});

it("names the tracker claim from the same plugin copy as the dispatcher", () => {
  const prompt =
    pickupPassArgv(
      { ...record, action: "pickup", servedPerson: "someone" },
      [],
    ).at(-1) ?? "";
  const tracker = join(SKILLS, "do-item/scripts/tracker.ts");
  expect(prompt).toContain(`using ${process.execPath} --no-env-file`);
  expect(prompt).toContain(`${tracker} claim '#1' --for someone`);
});
