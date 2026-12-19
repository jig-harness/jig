/** A provider account's credential, resolved through the host's command, and what a refusal holds. */
import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { accountStartupNeeds } from "../lib/account-startup.ts";
import type { ApplyState } from "../lib/actions/launch.ts";
import { allowListOf } from "../lib/actions/provider-check.ts";
import { identityOf } from "../lib/actions/account-identity.ts";
import type { Slots } from "../lib/accounts.ts";
import { providerRefusal } from "../../shared/machine-file/provider-allow.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  type CredentialSettings,
  providerIdentity,
} from "../../shared/machine-file/provider-account.ts";
import { maskCredentials, redactExact } from "../../shared/credentials.ts";
import {
  credentialResolved,
  holdForCredential,
  learnPrinted,
  MOST_VALUES_PER_COMMAND,
  resolveCredential,
} from "../lib/provider-credential.ts";
import { accountWall } from "../lib/walls.ts";

/** A credential command that runs `script` with Bun, the reference its last argument. */
function command(script: string, timeoutMs = 10_000): CredentialSettings {
  return {
    credentialCommand: [process.execPath, "-e", script],
    credentialTimeoutMs: timeoutMs,
    credentialEnv: [],
    providerHosts: {},
  };
}

/** A credential command that uses the shell only to leave a child process behind. */
function shellCommand(script: string, timeoutMs = 10_000): CredentialSettings {
  return {
    credentialCommand: ["sh", "-c", script],
    credentialTimeoutMs: timeoutMs,
    credentialEnv: [],
    providerHosts: {},
  };
}

const ECHO_REFERENCE =
  "process.stdout.write('value-for:' + process.argv.at(-1) + '\\n')";
const REFUSE =
  "process.stdout.write('half-printed-secret-0123'); process.stderr.write('vault says no for half-printed-secret-0123\\n'); process.exit(1)";

const ROUTER: MachineAccount = {
  name: "router",
  vendor: "claude",
  configDir: "/accounts/router",
  identity: providerIdentity("openrouter", "op://Jig/router/credential", null),
  maxPerAccount: 2,
  provider: {
    harness: "claude-code",
    provider: "openrouter",
    baseUrl: null,
    credential: "op://Jig/router/credential",
    billing: "pay-per-token",
    spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
    models: null,
  },
};

describe("resolving a credential reference", () => {
  it("removes one CRLF, refuses a NUL, and counts the length masking counts", async () => {
    const crlf = await resolveCredential(
      command("process.stdout.write('crlf-secret-value\\r\\n')"),
      "ref",
      process.env,
    );
    expect(crlf.ok && crlf.value).toBe("crlf-secret-value");
    const nul = await resolveCredential(
      command("process.stdout.write('nul-secret\\0value')"),
      "ref",
      process.env,
    );
    expect(!nul.ok && nul.failure.reason).toContain("NUL");
    // Three characters, nine bytes: exact masking could not replace it.
    const wide = await resolveCredential(
      command("process.stdout.write('\\u20ac\\u20ac\\u20ac')"),
      "ref",
      process.env,
    );
    expect(!wide.ok && wide.failure.reason).toContain("8 characters");
  });

  it("keeps a 4 KiB value whose command also prints 5 KiB of diagnostics", async () => {
    const expected = "cred4k-".repeat(585) + "k";
    const done = await resolveCredential(
      command(
        `process.stdout.write(${JSON.stringify(expected)}); process.stderr.write('diag5k-'.repeat(732))`,
      ),
      "ref",
      process.env,
    );
    expect(expected).toHaveLength(4096);
    expect(done.ok && done.value).toBe(expected);
  });

  it("keeps a 4 KiB value whose command prints diagnostics past the old combined limit", async () => {
    const expected = "cred4k-".repeat(585) + "k";
    const done = await resolveCredential(
      command(
        `process.stdout.write(${JSON.stringify(expected)}); process.stderr.write('diag20k-'.repeat(2500))`,
      ),
      "ref",
      process.env,
    );
    expect(done.ok && done.value).toBe(expected);
  });

  it("refuses a value with a malformed byte, which decodes to U+FFFD", async () => {
    const bad = await resolveCredential(
      command(
        "process.stdout.write(Buffer.from([0x61,0x62,0x63,0x64,0x65,0x66,0x67,0x68,0xff,0x69]))",
      ),
      "ref",
      process.env,
    );
    expect(!bad.ok && bad.failure.reason).toContain("not valid UTF-8");
  });

  it("prints the value for the reference appended as one argument, one trailing newline removed", async () => {
    const value = await resolveCredential(
      command(ECHO_REFERENCE),
      "op://Vault/an item/a 'field'",
      process.env,
    );
    expect(value).toEqual({
      ok: true,
      value: "value-for:op://Vault/an item/a 'field'",
    });
  });

  it("reports a command failure for a non-zero exit, an empty value, a value with a line break or one over 4 KiB", async () => {
    const cases: Array<[string, string]> = [
      [REFUSE, "the credential command exited 1"],
      ["process.stdout.write('\\n')", "printed no value"],
      ["process.stdout.write('one\\ntwo')", "line break inside it"],
      ["process.stdout.write('over4k-'.repeat(585) + 'xx')", "over 4 KiB"],
      ["process.stdout.write('short')", "under 8 characters"],
      [
        "process.stdout.write('half-printed-secret-line-one\\nhalf-printed-secret-line-two'); process.stderr.write('refused half-printed-secret-line-two\\n'); process.exit(1)",
        "the credential command exited 1; its error output is not recorded",
      ],
    ];
    for (const [script, why] of cases) {
      const value = await resolveCredential(
        command(script),
        "op://a/b/c",
        process.env,
      );
      expect(value.ok).toBe(false);
      if (value.ok) continue;
      expect(value.failure.code).toBe("credential-command");
      expect(value.failure.reason).toContain(why);
      expect(value.failure.reason).not.toContain("half-printed-secret");
    }
    expect(
      await resolveCredential(
        { ...command(ECHO_REFERENCE), credentialCommand: null },
        "op://a/b/c",
        process.env,
      ),
    ).toMatchObject({ ok: false, failure: { code: "credential-command" } });
  });

  it("does not treat a negated rate-limit diagnostic as a rate limit", async () => {
    const value = await resolveCredential(
      command(
        "process.stderr.write('not rate limited: authentication failed'); process.exit(1)",
      ),
      "ref",
      process.env,
    );
    expect(value).toMatchObject({
      ok: false,
      failure: { code: "credential-command" },
    });
  });

  it("refuses a part of a redaction marker, including a complete marker inside a longer value", async () => {
    for (const printed of [
      "redacted",
      "<redacted",
      "launch token",
      "oversized line",
      "[redacted: oversized line dropped]",
      "opaque-value-<redacted>-inside",
    ]) {
      const value = await resolveCredential(
        command(`process.stdout.write(${JSON.stringify(printed)})`),
        "ref",
        process.env,
      );
      expect(value).toMatchObject({
        ok: false,
        failure: { code: "credential-command" },
      });
    }
    const usable = await resolveCredential(
      command("process.stdout.write('REDACTED')"),
      "ref",
      process.env,
    );
    expect(usable.ok).toBe(true);
  });

  it("does not remember a refused marker, but remembers opaque failed output around it", async () => {
    await resolveCredential(
      command("process.stdout.write('redacted')"),
      "ref",
      process.env,
    );
    await resolveCredential(
      command(
        "process.stdout.write('launch token\\nopaque-failed-secret-1234 <redacted>'); process.exit(1)",
      ),
      "ref",
      process.env,
    );
    const masked = maskCredentials(
      "a <redacted> b [launch token] c redacted [redacted: oversized line dropped] d opaque-failed-secret-1234",
      "<redacted>",
    );
    expect(masked).toBe(
      "a <redacted> b [launch token] c redacted [redacted: oversized line dropped] d <redacted>",
    );
    expect(masked).toContain("[launch token]");
    expect(masked).toContain("[redacted: oversized line dropped]");
    expect(masked).toContain("<redacted>");
  });

  it("remembers a complete failed-output value even when its marker-separated fragments are short", async () => {
    const opaque = "prefix<redacted>suffix";
    await resolveCredential(
      command(
        `process.stdout.write(${JSON.stringify(opaque)}); process.exit(1)`,
      ),
      "ref",
      process.env,
    );
    expect(maskCredentials(`value ${opaque}`, "[masked]")).toBe(
      "value [masked]",
    );
    expect(maskCredentials("<redacted>", "[masked]")).toBe("<redacted>");
  });

  it("masks the union of overlapping exact credential values", () => {
    expect(
      redactExact(
        "longer-prefix-fixture<redacted>abcdef0123456789",
        "[masked]",
        ["longer-prefix-fixture<redacted>abcdef", "abcdef0123456789"],
      ),
    ).toBe("[masked]");
  });

  it("learns trimmed failed-output lines and marker-collision output", async () => {
    const trimmed = "trimmed-opaque-secret-1234";
    const stderrOnly = "opaque-stderr-diagnostic-1234";
    const failed = await resolveCredential(
      command(
        `process.stdout.write('pre\\n  ${trimmed}  \\npost'); process.stderr.write(${JSON.stringify(stderrOnly)}); process.exit(1)`,
      ),
      "ref",
      process.env,
    );
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("expected the credential command to fail");
    expect(failed.failure).toEqual({
      code: "credential-command",
      reason:
        "the credential command exited 1; its error output is not recorded",
    });
    expect(failed.failure.reason).not.toContain(stderrOnly);
    expect(maskCredentials(`pre\n  ${trimmed}  \npost`, "[masked]")).toBe(
      "pre\n[masked]\npost",
    );
    expect(maskCredentials(`diagnostic ${stderrOnly}`, "[masked]")).toBe(
      "diagnostic [masked]",
    );

    const collision = "marker-collision-secret-1234";
    const refused = await resolveCredential(
      command(`process.stdout.write('prefix<redacted>${collision}')`),
      "ref",
      process.env,
    );
    expect(refused).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("redaction marker") },
    });
    expect(maskCredentials(`value ${collision}`, "[masked]")).toBe(
      "value [masked]",
    );
    expect(
      maskCredentials(`value prefix<redacted>${collision}`, "[masked]"),
    ).toBe("value [masked]");
    expect(maskCredentials("<redacted>", "[masked]")).toBe("<redacted>");
  });

  it("refuses the launch when the command prints more distinct values than it may", async () => {
    // One distinct value per line: the line is already its own trimmed form.
    const lines = (count: number, tag: string) =>
      `Array.from({ length: ${count} }, (_, i) => '${tag}-' + String(i).padStart(6, '0')).join('\\n')`;
    const within = await resolveCredential(
      command(
        `process.stdout.write(${lines(MOST_VALUES_PER_COMMAND, "within")}); process.exit(1)`,
      ),
      "ref",
      process.env,
    );
    expect(within).toMatchObject({
      ok: false,
      failure: {
        code: "credential-command",
        reason: expect.stringContaining("exited 1"),
      },
    });
    expect(maskCredentials("within-000000", "[masked]")).toBe("[masked]");

    for (const exit of ["process.exit(1)", "process.exit(0)"]) {
      const flood = await resolveCredential(
        command(
          `process.stdout.write(${lines(MOST_VALUES_PER_COMMAND + 1, "flood")}); ${exit}`,
        ),
        "ref",
        process.env,
      );
      expect(flood).toEqual({
        ok: false,
        failure: {
          code: "credential-command",
          reason: `the credential command printed more than ${MOST_VALUES_PER_COMMAND} distinct values, more than can be kept out of what is recorded`,
        },
      });
    }
  });

  it("stops reading a command's output at the first value over the limit", () => {
    const value = (i: number) => `scan-${String(i).padStart(6, "0")}`;
    const count = MOST_VALUES_PER_COMMAND * 40;
    const output = Array.from({ length: count }, (_, i) => value(i)).join(
      "\r\n",
    );
    const learned = new Set<string>();
    const within = learnPrinted(output, learned);
    expect(learned.size).toBe(MOST_VALUES_PER_COMMAND + 1);
    expect(within).toBe(false);
    expect(learned.has(value(MOST_VALUES_PER_COMMAND))).toBe(true);
    expect(learned.has(value(MOST_VALUES_PER_COMMAND + 1))).toBe(false);
    expect(learned.has(value(count - 1))).toBe(false);
  });

  it("does not relay a failed credential command's stderr to its parent", async () => {
    const stderrOnly = "opaque-stderr-diagnostic-1234";
    const stdoutSentinel = "credential-command-ran-1234";
    const sentinelDirectory = mkdtempSync(
      join(tmpdir(), "provider-credential-"),
    );
    const sentinelPath = join(sentinelDirectory, "ran");
    const credentialModule = new URL(
      "../lib/provider-credential.ts",
      import.meta.url,
    ).href;
    const source = `
      import { resolveCredential } from ${JSON.stringify(credentialModule)};
      const result = await resolveCredential({
        credentialCommand: [process.execPath, "--no-env-file", "-e", ${JSON.stringify(
          `require("node:fs").writeSync(2, ${JSON.stringify(stderrOnly)}); require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, ${JSON.stringify(stdoutSentinel)}); process.exit(43)`,
        )}],
        credentialTimeoutMs: 10_000,
        credentialEnv: [],
        providerHosts: {},
      }, "ref", process.env);
      if (result.ok) throw new Error("expected credential command failure");
      console.log(result.failure.reason);
    `;
    try {
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", "-e", source],
        {
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: process.env.PATH ?? "" },
          timeout: 15_000,
        },
      );
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expectSpawnExit(
        { exitCode, stdout, stderr },
        0,
        "credential resolver child",
      );
      expect(stdout).toBe(
        "the credential command exited 43; its error output is not recorded\n",
      );
      expect(readFileSync(sentinelPath, "utf8")).toBe(stdoutSentinel);
      expect(stdout).not.toContain(stderrOnly);
      expect(stderr).toBe("");
    } finally {
      rmSync(sentinelDirectory, { recursive: true, force: true });
    }
  }, 20_000);

  it("is unreachable when the command does not answer in time", async () => {
    const printed = "timed-out-secret-1234";
    const value = await resolveCredential(
      command(
        `process.stdout.write(${JSON.stringify(printed)}); await Bun.sleep(10_000)`,
        1_000,
      ),
      "op://a/b/c",
      process.env,
    );
    expect(value).toMatchObject({
      ok: false,
      failure: { code: "unreachable" },
    });
    expect(maskCredentials(`value ${printed}`, "[masked]")).toBe(
      "value [masked]",
    );
  }, 10_000);

  it("refuses and masks output when the command leaves its process group alive", async () => {
    const printed = "surviving-group-secret-1234";
    const value = await resolveCredential(
      shellCommand(`printf %s ${JSON.stringify(printed)}; sleep 30 &`),
      "ref",
      process.env,
    );
    expect(value).toMatchObject({
      ok: false,
      failure: {
        code: "credential-command",
        reason: expect.stringContaining("background process"),
      },
    });
    expect(maskCredentials(`value ${printed}`, "[masked]")).toBe(
      "value [masked]",
    );
  });
});

describe("a provider account's refused credential", () => {
  it("holds the account with one need however often it is refused, and verified provider acceptance lifts the need", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-credential-"));
    for (let i = 0; i < 2; i++)
      holdForCredential(
        ROUTER,
        "the provider returned HTTP 401",
        3_600_000,
        root,
      );
    expect(accountWall(ROUTER, Date.now(), root)?.source).toContain(
      "the credential was refused (unauthorized)",
    );
    const needs = accountStartupNeeds([ROUTER], root);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      cause: "account-sign-in",
      repo: "host",
      target: "account router",
      reason: expect.stringContaining(
        "its reference op://Jig/router/credential resolves to a key the provider accepts",
      ),
    });
    credentialResolved(ROUTER, root);
    expect(accountStartupNeeds([ROUTER], root)).toEqual([]);
  });
});

describe("the tick's check of a provider account before a launch", () => {
  it("runs no credential command: the identity is derived, and the wrapper resolves the credential once", async () => {
    const root = mkdtempSync(join(tmpdir(), "provider-credential-"));
    const ran = join(root, "ran");
    const state = {
      machine: {
        credentials: command(
          `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "ran"); process.stdout.write("value-for-the-tick")`,
        ),
        runtimeTimeoutMs: 30_000,
        wallBackoffMs: 3_600_000,
      },
      runtime: { name: "tab" },
      root,
    } as unknown as ApplyState;
    const identity = await identityOf(state, {
      account: { ...ROUTER, configDir: root },
    } as unknown as Slots);
    expect(identity).toEqual({ ok: true });
    expect(existsSync(ran)).toBe(false);
  });
});

describe("the allow list a launch is checked against", () => {
  it("refuses every account for a repository a tick read no list for, and applies none where it read no lists", () => {
    const read = {
      allowedProviders: new Map([["example-org/alpha", ["anthropic"]]]),
    } as unknown as ApplyState;
    expect(allowListOf(read, "example-org/alpha")).toEqual({
      repo: "example-org/alpha",
      providers: ["anthropic"],
    });
    const missing = allowListOf(read, "example-org/beta");
    expect(missing).toEqual({
      repo: "example-org/beta",
      providers: null,
      unread: true,
    });
    expect(
      providerRefusal({ name: "work", vendor: "claude" }, missing),
    ).toContain("was not read this tick");
    expect(allowListOf({} as ApplyState, "example-org/beta")).toEqual({
      repo: "example-org/beta",
      providers: null,
    });
  });
});
