import { describe, expect, test } from "bun:test";
import {
  isolatedEnv,
  isolatedEnvProblem,
} from "../../../packages/harness/src/agent-env.ts";

const PINNED = [
  "/home/person/.local/share/mise/installs/biome/2.1.3/bin",
  "/home/person/.local/share/mise/installs/biome/2.1.3",
];

describe("an isolated agent's path for pinned tools", () => {
  test("puts the repository's pinned tools before the system's programs", () => {
    const path = `${PINNED.join(":")}:/usr/local/bin:/usr/bin:/bin`;
    const env = isolatedEnv({}, "claude-code", undefined, path);
    expect(env.PATH).toBe(path);
    expect(env.HOME).toBe("/run/jig/home");
    expect(
      isolatedEnvProblem(env, "claude-code", undefined, path),
    ).toBeUndefined();
    expect(isolatedEnvProblem(env, "claude-code", undefined)).toContain(
      "PATH has another value",
    );
  });

  test("keeps the system's path when no tool is pinned", () => {
    expect(isolatedEnv({}, "claude-code").PATH).toBe(
      "/usr/local/bin:/usr/bin:/bin",
    );
  });
});
