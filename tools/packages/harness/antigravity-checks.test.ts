// Scope: the Antigravity adapter's preflight checks: which models
// select it, the CLI versions it accepts, the environment it strips of keys,
// the redaction of sign-in values, and how a failed run is classified.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ANTIGRAVITY_MIN_VERSION,
  ANTIGRAVITY_PROFILE_ENV,
  antigravityVersionProblem,
  classifyAntigravityFailure,
  NO_KEYRING,
  probeAntigravityCli,
  redactOAuthText,
  validateProfileDir,
} from "../../../packages/harness/src/antigravity.ts";
import { agentEnv } from "../../../packages/harness/src/agent-env.ts";
import { toolFor } from "../../../packages/harness/src/tools.ts";
import { SUCCESS_STDOUT } from "./antigravity-fixture.ts";

describe("Antigravity standalone harness unit checks", () => {
  test("selects antigravity for native Gemini model slugs and checks version range", () => {
    expect(toolFor("gemini-4-neon-high")).toBe("antigravity");
    expect(toolFor("gemini-4-carbon-medium")).toBe("antigravity");
    expect(toolFor("gemini-pro-orchestrator-neon")).toBe("antigravity");
    expect(antigravityVersionProblem("1.6.0")).toBeUndefined();
    expect(antigravityVersionProblem(ANTIGRAVITY_MIN_VERSION)).toBeUndefined();
    expect(antigravityVersionProblem("1.5.19")).toContain("below");
    expect(antigravityVersionProblem("2.0.0")).toContain("1.x");
    expect(antigravityVersionProblem("garbage")).toContain("could not read");
  });

  test.skipIf(process.platform !== "linux")(
    "a stuck version command holds the runner, but an order deadline does not",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "agy-probe-"));
      const program = join(dir, "agy");
      try {
        writeFileSync(program, "#!/bin/sh\nexec /bin/sleep 30\n", {
          mode: 0o700,
        });
        const probe = (budgetMs: number) =>
          probeAntigravityCli({
            program,
            probeEnv: {},
            deadlineAtMs: Date.now() + budgetMs,
          });
        expect(await probe(60_000)).toMatchObject({
          code: "deadline-passed",
          toolUnavailable: true,
        });
        const orderExpired = await probe(200);
        expect(orderExpired).toMatchObject({ code: "deadline-passed" });
        expect(orderExpired).not.toHaveProperty("toolUnavailable");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    15_000,
  );

  test("refuses the person's own home as the runner's sign-in directory", () => {
    const person = realpathSync(mkdtempSync(join(tmpdir(), "agy-person-")));
    const before = process.env.HOME;
    process.env.HOME = person;
    try {
      expect(validateProfileDir(person)).toMatchObject({
        code: "effect-forbidden",
      });
    } finally {
      process.env.HOME = before;
    }
    expect(validateProfileDir(person)).toBeUndefined();
  });

  test("isolates personal profile env and strips API keys, ADC, and forge secrets", () => {
    const env = agentEnv(
      {
        HOME: "/home/other",
        [ANTIGRAVITY_PROFILE_ENV]: "/var/lib/jig/profiles/alice",
        GEMINI_API_KEY: "AIza-secret",
        GOOGLE_API_KEY: "g-secret",
        GOOGLE_CLOUD_API_KEY: "gcp-secret",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/adc.json",
        AGY_ADC_AUTH: "true",
        GH_TOKEN: "ghp_secret",
        ANTHROPIC_API_KEY: "sk-ant",
      },
      "antigravity",
    );
    expect(env.HOME).toBe("/var/lib/jig/profiles/alice");
    // The person's keyring is out of reach, so the sign-in stays in the file.
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe(NO_KEYRING);
    expect(env.XDG_CONFIG_HOME).toBe("/var/lib/jig/profiles/alice/config");
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
    expect(env.GOOGLE_CLOUD_API_KEY).toBeUndefined();
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    expect(env.AGY_ADC_AUTH).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();

    // Missing JIG_ANTIGRAVITY_HOME strips ambient host HOME/XDG_* rather than inheriting them.
    const noProfileEnv = agentEnv(
      { HOME: "/home/host-user", XDG_CONFIG_HOME: "/home/host-user/.config" },
      "antigravity",
    );
    expect(noProfileEnv.HOME).toBeUndefined();
    expect(noProfileEnv.XDG_CONFIG_HOME).toBeUndefined();
  });

  test("redacts raw OAuth values including trailing-dash tokens and API keys without leaking secrets", () => {
    const raw =
      'status 401 Bearer ya29.a0AfH6SMBxSECRET123- refresh_token="1//0gSECRETREFRESH-" key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz-';
    const cleaned = redactOAuthText(raw);
    expect(cleaned).not.toContain("ya29.");
    expect(cleaned).not.toContain("1//0gSECRET");
    expect(cleaned).not.toContain("AIzaSy");
    const auth = classifyAntigravityFailure({
      code: 1,
      signal: null,
      stdout: JSON.stringify({
        conversation_id: "",
        status: "ERROR",
        response: "",
        error: `authentication required: ${raw}`,
      }),
      stderr: "",
    });
    expect(auth?.code).toBe("unauthorized");
    expect(auth?.reason).not.toContain("ya29.");
    expect(auth?.reason).not.toContain("1//0gSECRET");
    // Assistant prose mentioning permission phrases inside JSON response does NOT trigger false refusal.
    expect(
      classifyAntigravityFailure({
        code: 0,
        signal: null,
        stdout: JSON.stringify({
          conversation_id: "c-prose",
          status: "SUCCESS",
          response:
            "This review notes permission denied and soft-denied edge cases.",
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
        stderr: "",
      }),
    ).toBeUndefined();
    // Corrupted trailing JSON line fails closed rather than falling back to an earlier status object.
    expect(
      classifyAntigravityFailure({
        code: 0,
        signal: null,
        stdout: `${SUCCESS_STDOUT}\n{"event":"result","result":`,
        stderr: "",
      })?.code,
    ).toBe("internal-defect");
  });
});
