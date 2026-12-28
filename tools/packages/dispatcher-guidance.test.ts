import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import {
  digestOf,
  guidancePath,
  launchGuidance,
  readGuidance,
} from "../../packages/dispatcher/src/host/guidance.ts";

const digest = `sha256:${"a".repeat(64)}`;
const config = {
  instance: "hub",
  state: "/srv/jig",
  harness: {
    program: "/opt/jig",
    manifestDigest: digest,
    packageDigest: digest,
  },
  repositories: { "acme/app": "/srv/app" },
  execution: { model: "claude-sonnet-5-5", procedure: "do-item", minutes: 60 },
  git: "/usr/bin/git",
  gh: "/usr/bin/gh",
};

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function profile(name: string, text: string): string {
  const dir = mkdtempSync(join(homedir(), ".jig-guidance-test-"));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}

const runner = (
  kind: "claude" | "codex" | "opencode" | "antigravity",
  model: string,
) => ({ kind, model });

test("reads guidance profiles by model family and stage", () => {
  const { guidance } = parseHostConfig({
    ...config,
    guidance: {
      families: { sonnet: "/srv/guidance/sonnet.md" },
      stages: {
        repair: "/srv/guidance/repair.md",
        review: { sonnet: "/srv/guidance/review-sonnet.md" },
      },
    },
  });
  const claude = runner("claude", "claude-sonnet-5-5");
  expect(guidancePath(guidance, claude, "pickup")).toBe(
    "/srv/guidance/sonnet.md",
  );
  expect(guidancePath(guidance, claude, "repair")).toBe(
    "/srv/guidance/repair.md",
  );
  expect(guidancePath(guidance, claude, "review")).toBe(
    "/srv/guidance/review-sonnet.md",
  );
  expect(
    guidancePath(guidance, runner("codex", "gpt-6.1-terra"), "pickup"),
  ).toBeUndefined();
  expect(guidancePath(guidance, claude, "followup")).toBe(
    "/srv/guidance/sonnet.md",
  );
});

test("does not read guidance for a harness that cannot add it", () => {
  const { guidance } = parseHostConfig({
    ...config,
    guidance: {
      families: { sonnet: "/srv/guidance/sonnet.md" },
    },
  });
  expect(
    guidancePath(guidance, runner("opencode", "openrouter/sonnet"), "pickup"),
  ).toBeUndefined();
  expect(
    guidancePath(guidance, runner("antigravity", "gemini-3-pro"), "pickup"),
  ).toBeUndefined();
});

test("records the digest of the text the run gets", () => {
  const file = profile("guidance.md", "Prefer small changes.\n");
  const read = readGuidance(
    { families: { sonnet: file }, stages: {} },
    runner("claude", "claude-sonnet-5-5"),
    "pickup",
  );
  expect(read).toEqual({
    ok: true,
    value: {
      text: "Prefer small changes.",
      digest: digestOf("Prefer small changes."),
    },
  });
  if (read.ok) expect(read.value?.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
});

test("refuses guidance that cannot be read", () => {
  const empty = profile("empty.md", "  \n");
  const nul = profile("nul.md", "before\0after\n");
  const shared = profile("shared.md", "guidance\n");
  chmodSync(shared, 0o664);
  for (const file of [
    join(homedir(), ".jig-no-such-guidance-file.md"),
    empty,
    nul,
    shared,
  ]) {
    const read = readGuidance(
      { families: { sonnet: file }, stages: {} },
      runner("claude", "claude-sonnet-5-5"),
      "pickup",
    );
    expect(read.ok).toBe(false);
  }
});

test("refuses an unknown guidance stage or a relative profile", () => {
  expect(() =>
    parseHostConfig({
      ...config,
      guidance: { families: {}, stages: { steward: "/srv/guidance.md" } },
    }),
  ).toThrow();
  expect(() =>
    parseHostConfig({
      ...config,
      guidance: { families: { sonnet: "guidance.md" }, stages: {} },
    }),
  ).toThrow();
  expect(() =>
    parseHostConfig({
      ...config,
      guidance: { families: { sonnett: "/srv/guidance.md" }, stages: {} },
    }),
  ).toThrow(/not a model family/);
  expect(() =>
    parseHostConfig({
      ...config,
      guidance: {
        families: {},
        stages: { review: { sonnett: "/srv/guidance.md" } },
      },
    }),
  ).toThrow(/not a model family/);
});

test("refuses guidance that escaping would make too long for one argument", () => {
  const file = profile("controls.md", "\u0001".repeat(20_000));
  const read = readGuidance(
    { families: { terra: file }, stages: {} },
    runner("codex", "gpt-6.1-terra"),
    "pickup",
  );
  expect(read).toMatchObject({ ok: false });
  if (!read.ok) expect(read.reason).toContain("once escaped");
});

/** A seat for `launchGuidance`, on the given model at the pickup stage. */
const seatOn = (model: string) =>
  ({
    runner: () => ({
      name: "sample",
      kind: "claude",
      model,
      procedure: "do-item",
      minutes: 5,
      slots: 1,
    }),
    route: { stage: "pickup" },
    reason: () => undefined,
  }) as unknown as Parameters<typeof launchGuidance>[1];

test("the launch records the digest of the text its harness gets", () => {
  const file = profile("guidance.md", "Prefer small changes.\n");
  const host = parseHostConfig({
    ...config,
    guidance: { families: { sonnet: file }, stages: {} },
  });
  const launch = launchGuidance(
    host,
    seatOn("claude-sonnet-5-5"),
    "acme/app",
    {},
  );
  expect(launch.env.JIG_BRIEF_GUIDANCE).toBe("Prefer small changes.");
  expect(launch.selection().route?.briefProfile).toBe(
    digestOf("Prefer small changes."),
  );
});

test("clears inherited guidance when the launch selects none", () => {
  const file = profile("guidance.md", "Prefer small changes.\n");
  const host = parseHostConfig({
    ...config,
    guidance: { families: { sonnet: file }, stages: {} },
  });
  for (const launch of [
    launchGuidance(
      parseHostConfig(config),
      seatOn("claude-sonnet-5-5"),
      "acme/app",
      {},
    ),
    launchGuidance(host, seatOn("claude-opus-5-5"), "acme/app", {}),
  ]) {
    expect(launch.selection().route).not.toHaveProperty("briefProfile");
    expect(launch.env.JIG_BRIEF_GUIDANCE).toBe("");
  }
});
