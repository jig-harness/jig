/**
 * The attach fixture's environment: a clone's child processes inherit nothing
 * of a drive pass's own `JIG_DRIVE_PASS_` family, known or not.
 */
import { describe, expect, test } from "bun:test";
import { cleanEnv } from "./attach-pr-fixtures.ts";

describe("cleanEnv", () => {
  test("drops every inherited JIG_DRIVE_PASS_ variable and keeps the rest", () => {
    const env = cleanEnv({
      JIG_DRIVE_PASS_GUARD: "1",
      JIG_DRIVE_PASS_SHIM_DIR: "/nonexistent/shims",
      JIG_DRIVE_PASS_SHIM_DEPTH: "2",
      JIG_DRIVE_PASS_TOKEN: "secret",
      JIG_DRIVE_PASS_UNKNOWN_FUTURE: "x",
      DRIVE_PR_TARGET: "7",
      GIT_DIR: "/x",
      JIG_UNRELATED_KEPT: "kept",
      HOME: "/h",
    });
    expect(env).toEqual({ JIG_UNRELATED_KEPT: "kept", HOME: "/h" });
  });
});
