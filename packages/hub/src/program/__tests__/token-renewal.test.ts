import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readToken } from "../sources-config.ts";
import {
  createAppJwt,
  GITHUB_TOKEN_RENEWAL_ALARM,
  renewGithubInstallationToken,
  type TokenRenewalAlarm,
  type TokenRenewalFailureCode,
  type TokenRenewalRecovery,
} from "../token-renewal.ts";
import {
  readTokenRenewalConfig,
  type TokenRenewalConfig,
} from "../token-renewal-config.ts";
import {
  defaultFileOps,
  readRenewalState,
  writeAtomicPrivateFile,
} from "../token-renewal-files.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-token-renewal-"));
  directories.push(dir);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });
  const privateKeyPem = privateKey.export({
    type: "pkcs8",
    format: "pem",
  }) as string;
  const privateKeyFile = join(dir, "app-private-key.pem");
  writeFileSync(privateKeyFile, privateKeyPem, { mode: 0o600 });
  const registryTokenFile = join(dir, "registry-token");
  const githubTokenFile = join(dir, "github-token");
  const stateFile = join(dir, "renewal-state.json");
  const alarmFile = join(dir, "renewal-alarm.json");
  const config: TokenRenewalConfig = {
    appId: "123456",
    installationId: "987654321",
    privateKeyFile,
    tokenFiles: [registryTokenFile, githubTokenFile],
    stateFile,
    alarmFile,
    requestTimeoutMs: 5_000,
  };
  return {
    dir,
    privateKey,
    publicKey,
    privateKeyPem,
    privateKeyFile,
    registryTokenFile,
    githubTokenFile,
    stateFile,
    alarmFile,
    config,
  };
}

describe("token renewal configuration", () => {
  test("accepts a complete valid config and rejects unknown, invalid or write-scoped fields", () => {
    const ws = workspace();
    const configPath = join(ws.dir, "renew.json");
    const valid: TokenRenewalConfig = {
      appId: "Iv1.abcdef012345",
      installationId: "42",
      privateKeyFile: ws.privateKeyFile,
      tokenFiles: [ws.registryTokenFile, ws.githubTokenFile],
      stateFile: ws.stateFile,
      tokenOwner: { uid: 1001, gid: 1001 },
      alarmFile: ws.alarmFile,
      alarmCommand: ["/usr/bin/env", "true"],
      repositories: ["sample", ".jig-hub-authority"],
      permissions: {
        metadata: "read",
        contents: "read",
        pull_requests: "read",
      },
      requestTimeoutMs: 10_000,
    };
    writeFileSync(configPath, JSON.stringify(valid));
    expect(readTokenRenewalConfig(configPath)).toEqual(valid);

    const invalidCases: Record<string, unknown>[] = [
      { ...valid, unexpected: true },
      { ...valid, appId: "" },
      { ...valid, installationId: "0" },
      { ...valid, installationId: "abc" },
      { ...valid, privateKeyFile: "relative/key.pem" },
      { ...valid, tokenFiles: [] },
      { ...valid, tokenFiles: [ws.registryTokenFile, ws.registryTokenFile] },
      { ...valid, stateFile: ws.registryTokenFile },
      { ...valid, alarmFile: ws.stateFile },
      { ...valid, tokenOwner: { uid: -1, gid: 1000 } },
      { ...valid, tokenOwner: { uid: 1000 } },
      { ...valid, alarmCommand: ["relative-bin"] },
      { ...valid, permissions: { contents: "write" } },
      { ...valid, permissions: {} },
      { ...valid, repositories: ["../escape"] },
      { ...valid, requestTimeoutMs: 500 },
    ];
    for (const bad of invalidCases) {
      writeFileSync(configPath, JSON.stringify(bad));
      expect(() => readTokenRenewalConfig(configPath)).toThrow();
    }
  });
});

describe("GitHub App JWT signing", () => {
  test("mints an RS256 JWT verifiable by the matching public key within GitHub's 10-minute cap", () => {
    const { privateKey, publicKey } = workspace();
    const nowMs = Temporal.Instant.from(
      "2026-12-20T09:00:00Z",
    ).epochMilliseconds;
    const jwt = createAppJwt("Iv23liExample", privateKey, nowMs);
    const parts = jwt.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedPayload, encodedSig] = parts;
    const header = JSON.parse(
      Buffer.from(encodedHeader ?? "", "base64url").toString("utf8"),
    );
    const payload = JSON.parse(
      Buffer.from(encodedPayload ?? "", "base64url").toString("utf8"),
    );
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload).toEqual({
      iat: Math.floor(nowMs / 1000) - 60,
      exp: Math.floor(nowMs / 1000) + 540,
      iss: "Iv23liExample",
    });
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    const ok = verify(
      "RSA-SHA256",
      Buffer.from(`${encodedHeader}.${encodedPayload}`),
      publicKey,
      Buffer.from(encodedSig ?? "", "base64url"),
    );
    expect(ok).toBe(true);
  });
});

describe("atomic token file writes", () => {
  test("writes mode 0600, applies configured owner before rename, and leaves no temp file on failure", () => {
    const ws = workspace();
    const events: string[] = [];
    const baseOps = defaultFileOps();
    const ops = {
      ...baseOps,
      fchmodSync(fd: number, mode: number) {
        events.push(`fchmod:${mode.toString(8)}`);
        return baseOps.fchmodSync(fd, mode);
      },
      fchownSync(_fd: number, uid: number, gid: number) {
        events.push(`fchown:${uid}:${gid}`);
        // Skip real chown when testing a synthetic UID without root.
      },
      renameSync(from: string, to: string) {
        events.push("rename");
        return baseOps.renameSync(from, to);
      },
    };
    writeAtomicPrivateFile(ws.registryTokenFile, "ghs_token_v1\n", {
      owner: { uid: 2222, gid: 3333 },
      ops,
    });
    expect(events).toEqual(["fchmod:600", "fchown:2222:3333", "rename"]);
    expect(statSync(ws.registryTokenFile).mode & 0o777).toBe(0o600);
    expect(readToken(ws.registryTokenFile)).toBe("ghs_token_v1");

    // A failing fchown leaves no temp file behind and preserves the prior file.
    const failingOps = {
      ...baseOps,
      fchownSync() {
        throw new Error("EPERM");
      },
    };
    expect(() =>
      writeAtomicPrivateFile(ws.registryTokenFile, "ghs_token_v2\n", {
        owner: { uid: 2222, gid: 3333 },
        ops: failingOps,
      }),
    ).toThrow();
    expect(readToken(ws.registryTokenFile)).toBe("ghs_token_v1");
    expect(
      readdirSync(ws.dir).filter((name) => name.includes(".tmp-")),
    ).toEqual([]);
  });

  test("a reader sees the complete prior token mid-write and across real concurrent-process renewals", async () => {
    const ws = workspace();
    const tokenA = `ghs_${"A".repeat(200)}`;
    const tokenB = `ghs_${"B".repeat(200)}`;
    writeAtomicPrivateFile(ws.registryTokenFile, `${tokenA}\n`);
    writeAtomicPrivateFile(ws.githubTokenFile, `${tokenA}\n`);

    // 1. Deterministic mid-write check: before renameSync, the target file
    // still holds the full previous token with mode 0600; after renameSync,
    // it holds the full new token.
    const baseOps = defaultFileOps();
    let midWriteChecks = 0;
    let renamed = false;
    const observingOps = {
      ...baseOps,
      writeSync(
        fd: number,
        buffer: Uint8Array,
        offset: number,
        length: number,
      ) {
        const result = baseOps.writeSync(fd, buffer, offset, length);
        expect(readToken(ws.registryTokenFile)).toBe(tokenA);
        expect(statSync(ws.registryTokenFile).mode & 0o777).toBe(0o600);
        midWriteChecks += 1;
        return result;
      },
      fsyncSync(fd: number) {
        baseOps.fsyncSync(fd);
        expect(readToken(ws.registryTokenFile)).toBe(renamed ? tokenB : tokenA);
        midWriteChecks += 1;
      },
      renameSync(from: string, to: string) {
        expect(readToken(ws.registryTokenFile)).toBe(tokenA);
        baseOps.renameSync(from, to);
        renamed = true;
      },
    };
    writeAtomicPrivateFile(ws.registryTokenFile, `${tokenB}\n`, {
      ops: observingOps,
    });
    expect(midWriteChecks).toBeGreaterThanOrEqual(2);
    expect(readToken(ws.registryTokenFile)).toBe(tokenB);

    // 2. Real OS-level concurrency: a separate child process reads both files
    // continuously while this process performs rapid atomic replacements.
    const readyFile = join(ws.dir, "ready");
    const stopFile = join(ws.dir, "stop");
    const readerScript = `
      import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
      const [readyFile, stopFile, f1, f2, tokenA, tokenB] = process.argv.slice(2);
      let reads = 0;
      writeFileSync(readyFile, "ready");
      while (!existsSync(stopFile) || reads < 10) {
        for (const file of [f1, f2]) {
          const mode = statSync(file).mode & 0o777;
          if (mode !== 0o600) {
            console.error("BAD_MODE:" + mode.toString(8));
            process.exitCode = 2;
            break;
          }
          const value = readFileSync(file, "utf8").trim();
          if (value !== tokenA && value !== tokenB) {
            console.error("PARTIAL:" + value.length);
            process.exitCode = 3;
            break;
          }
          reads += 1;
        }
        if (process.exitCode) break;
      }
      console.log(String(reads));
    `;
    const readerFile = join(ws.dir, "reader.ts");
    writeFileSync(readerFile, readerScript);
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        "--no-env-file",
        readerFile,
        readyFile,
        stopFile,
        ws.registryTokenFile,
        ws.githubTokenFile,
        tokenA,
        tokenB,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    try {
      const deadline = performance.now() + 5_000;
      while (!existsSync(readyFile) && performance.now() < deadline)
        await Bun.sleep(5);
      expect(existsSync(readyFile)).toBe(true);
      for (let i = 0; i < 80; i += 1) {
        const next = i % 2 === 0 ? tokenA : tokenB;
        writeAtomicPrivateFile(ws.registryTokenFile, `${next}\n`);
        writeAtomicPrivateFile(ws.githubTokenFile, `${next}\n`);
      }
    } finally {
      writeFileSync(stopFile, "done");
    }
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    expect(Number(stdout.trim())).toBeGreaterThanOrEqual(10);
  });
});

describe("renewal lifecycle and App-access-removed alarm drill", () => {
  test("mints to both files, alarms with currentTokenEndsAt when App access is removed, and recovers", async () => {
    const ws = workspace();
    let nowMs = Temporal.Instant.from("2026-12-20T09:00:00Z").epochMilliseconds;
    const expiresV1 = "2026-12-20T10:00:00Z";
    const expiresV2 = "2026-12-20T10:30:00Z";
    let mode: "ok-v1" | "access-removed" | "ok-v2" = "ok-v1";
    const events: (TokenRenewalAlarm | TokenRenewalRecovery)[] = [];
    const commandPayloads: string[] = [];

    const fakeFetch = async (url: string, init?: RequestInit) => {
      expect(url).toBe(
        "https://api.github.com/app/installations/987654321/access_tokens",
      );
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("manual");
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      expect(auth?.startsWith("Bearer ")).toBe(true);
      const jwt = auth?.slice("Bearer ".length) ?? "";
      const [h, p, s] = jwt.split(".");
      expect(
        verify(
          "RSA-SHA256",
          Buffer.from(`${h}.${p}`),
          ws.publicKey,
          Buffer.from(s ?? "", "base64url"),
        ),
      ).toBe(true);
      if (mode === "ok-v1") {
        return Response.json(
          { token: "ghs_first_token_secret", expires_at: expiresV1 },
          { status: 201 },
        );
      }
      if (mode === "access-removed") {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403 },
        );
      }
      return Response.json(
        { token: "ghs_second_token_secret", expires_at: expiresV2 },
        { status: 201 },
      );
    };

    const configWithAlarmCmd: TokenRenewalConfig = {
      ...ws.config,
      alarmCommand: ["/usr/local/bin/alarm"],
    };

    // 1. Initial renewal writes both token files with mode 0600 and saves expiry.
    const first = await renewGithubInstallationToken(configWithAlarmCmd, {
      fetch: fakeFetch,
      nowMs: () => nowMs,
      onEvent: (event) => events.push(event),
      runAlarmCommand: (_cmd, payload) => {
        commandPayloads.push(payload);
        return true;
      },
    });
    expect(first).toEqual({
      ok: true,
      expiresAt: "2026-12-20T10:00:00Z",
      expiresAtMs: Temporal.Instant.from(expiresV1).epochMilliseconds,
      files: 2,
      recovered: false,
    });
    expect(readToken(ws.registryTokenFile)).toBe("ghs_first_token_secret");
    expect(readToken(ws.githubTokenFile)).toBe("ghs_first_token_secret");
    expect(statSync(ws.registryTokenFile).mode & 0o777).toBe(0o600);
    expect(statSync(ws.githubTokenFile).mode & 0o777).toBe(0o600);
    expect(existsSync(ws.alarmFile)).toBe(false);
    expect(commandPayloads).toHaveLength(0);

    // 2. 15 minutes later (45 minutes before expiry), App access is removed.
    nowMs = Temporal.Instant.from("2026-12-20T09:15:00Z").epochMilliseconds;
    mode = "access-removed";
    const failed = await renewGithubInstallationToken(configWithAlarmCmd, {
      fetch: fakeFetch,
      nowMs: () => nowMs,
      onEvent: (event) => events.push(event),
      runAlarmCommand: (_cmd, payload) => {
        commandPayloads.push(payload);
        return true;
      },
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("expected failure");
    expect(failed.alarm).toEqual({
      level: "error",
      event: "hub.github-token-renewal-alarm",
      alarm: GITHUB_TOKEN_RENEWAL_ALARM,
      reason: "app-access-denied",
      httpStatus: 403,
      currentTokenEndsAt: "2026-12-20T10:00:00Z",
      secondsRemaining: 2700,
      expired: false,
      consecutiveFailures: 1,
      at: "2026-12-20T09:15:00Z",
    });
    // Prior token files stay intact until the old token actually expires.
    expect(readToken(ws.registryTokenFile)).toBe("ghs_first_token_secret");
    expect(readToken(ws.githubTokenFile)).toBe("ghs_first_token_secret");
    // Alarm file and alarm command both received the exact named alarm without secrets.
    const writtenAlarm = JSON.parse(readFileSync(ws.alarmFile, "utf8"));
    expect(writtenAlarm).toEqual(failed.alarm);
    expect(commandPayloads).toHaveLength(1);
    expect(JSON.parse(commandPayloads[0] ?? "")).toEqual(failed.alarm);
    const serialized = JSON.stringify({
      events,
      writtenAlarm,
      commandPayloads,
    });
    expect(serialized).not.toContain("ghs_first_token_secret");
    expect(serialized).not.toContain("PRIVATE KEY");

    // 3. 15 minutes later, App access is restored; renewal succeeds and clears the alarm.
    nowMs = Temporal.Instant.from("2026-12-20T09:30:00Z").epochMilliseconds;
    mode = "ok-v2";
    const recovered = await renewGithubInstallationToken(configWithAlarmCmd, {
      fetch: fakeFetch,
      nowMs: () => nowMs,
      onEvent: (event) => events.push(event),
      runAlarmCommand: (_cmd, payload) => {
        commandPayloads.push(payload);
        return true;
      },
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) throw new Error("expected recovery");
    expect(recovered.recovered).toBe(true);
    expect(recovered.recovery).toEqual({
      level: "info",
      event: "hub.github-token-renewal-recovered",
      alarm: GITHUB_TOKEN_RENEWAL_ALARM,
      expiresAt: "2026-12-20T10:30:00Z",
      previousFailures: 1,
      at: "2026-12-20T09:30:00Z",
    });
    expect(readToken(ws.registryTokenFile)).toBe("ghs_second_token_secret");
    expect(readToken(ws.githubTokenFile)).toBe("ghs_second_token_secret");
    expect(existsSync(ws.alarmFile)).toBe(false);
    expect(readRenewalState(ws.stateFile)).toMatchObject({
      expiresAt: "2026-12-20T10:30:00Z",
      consecutiveFailures: 0,
      alarmActive: false,
    });
  });

  test("retries transient 5xx once and alarms on insecure private key file", async () => {
    const ws = workspace();
    const nowMs = Temporal.Instant.from(
      "2026-12-20T09:00:00Z",
    ).epochMilliseconds;
    let attempts = 0;
    const flaky = await renewGithubInstallationToken(ws.config, {
      fetch: async () => {
        attempts += 1;
        if (attempts === 1) return new Response("unavailable", { status: 503 });
        return Response.json(
          { token: "ghs_after_retry", expires_at: "2026-12-20T10:00:00Z" },
          { status: 201 },
        );
      },
      nowMs: () => nowMs,
      sleep: () => Promise.resolve(),
    });
    expect(flaky.ok).toBe(true);
    expect(attempts).toBe(2);

    // Loose permissions on the private key file refuse renewal and raise the alarm.
    chmodSync(ws.privateKeyFile, 0o644);
    const badMode = await renewGithubInstallationToken(ws.config, {
      fetch: async () => {
        throw new Error("should not call GitHub");
      },
      nowMs: () => nowMs + 900_000,
    });
    expect(badMode.ok).toBe(false);
    if (badMode.ok) throw new Error("expected alarm");
    expect(badMode.alarm.reason).toBe("insecure-secret-file");
    expect(badMode.alarm.currentTokenEndsAt).toBe("2026-12-20T10:00:00Z");
    expect(badMode.alarm.expired).toBe(false);
    chmodSync(ws.privateKeyFile, 0o600);
  });

  test("classifies redirects, 404, 429, expired tokens, non-RSA keys, partial writes and failing alarm commands", async () => {
    const ws = workspace();
    const t0 = Temporal.Instant.from("2026-12-20T09:00:00Z").epochMilliseconds;
    const okFirst = await renewGithubInstallationToken(ws.config, {
      fetch: async () =>
        Response.json(
          { token: "ghs_baseline", expires_at: "2026-12-20T10:00:00Z" },
          { status: 201 },
        ),
      nowMs: () => t0,
    });
    expect(okFirst.ok).toBe(true);

    const cases: [Response, TokenRenewalFailureCode][] = [
      [
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.test" },
        }),
        "invalid-reply",
      ],
      [
        Response.json({ message: "Not Found" }, { status: 404 }),
        "installation-not-found",
      ],
      [
        Response.json({ message: "Rate limit" }, { status: 429 }),
        "github-rate-limited",
      ],
      [
        Response.json(
          { token: "ghs_expired", expires_at: "2026-12-20T08:59:00Z" },
          { status: 201 },
        ),
        "token-already-expired",
      ],
    ];
    for (const [response, expectedReason] of cases) {
      const outcome = await renewGithubInstallationToken(ws.config, {
        fetch: async () => response,
        nowMs: () => t0 + 900_000,
      });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) throw new Error("expected failure");
      expect(outcome.alarm.reason).toBe(expectedReason);
      expect(outcome.alarm.currentTokenEndsAt).toBe("2026-12-20T10:00:00Z");
    }

    // Failing alarmCommand marks alarmCommandFailed without hiding the alarm.
    const failedHook = await renewGithubInstallationToken(
      { ...ws.config, alarmCommand: ["/usr/local/bin/fail"] },
      {
        fetch: async () => new Response("denied", { status: 403 }),
        nowMs: () => t0 + 900_000,
        runAlarmCommand: () => false,
      },
    );
    expect(failedHook.ok).toBe(false);
    if (failedHook.ok) throw new Error("expected failure");
    expect(failedHook.alarm.alarmCommandFailed).toBe(true);
    expect(JSON.parse(readFileSync(ws.alarmFile, "utf8"))).toEqual(
      failedHook.alarm,
    );

    // Partial write failure across tokenFiles preserves prior expiresAt in stateFile.
    const baseOps = defaultFileOps();
    let renames = 0;
    const partialWrite = await renewGithubInstallationToken(ws.config, {
      fetch: async () =>
        Response.json(
          { token: "ghs_new_partial", expires_at: "2026-12-20T10:15:00Z" },
          { status: 201 },
        ),
      nowMs: () => t0 + 900_000,
      fileOps: {
        ...baseOps,
        renameSync(from, to) {
          renames += 1;
          if (renames === 2) throw new Error("ENOSPC");
          return baseOps.renameSync(from, to);
        },
      },
    });
    expect(partialWrite.ok).toBe(false);
    if (partialWrite.ok) throw new Error("expected partial write failure");
    expect(partialWrite.alarm.reason).toBe("token-write-failed");
    expect(partialWrite.alarm.currentTokenEndsAt).toBe("2026-12-20T10:00:00Z");
    expect(readRenewalState(ws.stateFile)?.expiresAt).toBe(
      "2026-12-20T10:00:00Z",
    );

    // Non-RSA private key fails with invalid-private-key without calling GitHub.
    const edKey = generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    });
    writeFileSync(ws.privateKeyFile, edKey, { mode: 0o600 });
    const badKey = await renewGithubInstallationToken(ws.config, {
      fetch: async () => {
        throw new Error("should not call GitHub");
      },
      nowMs: () => t0 + 900_000,
    });
    expect(badKey.ok).toBe(false);
    if (badKey.ok) throw new Error("expected invalid-private-key");
    expect(badKey.alarm.reason).toBe("invalid-private-key");

    // Symlinked private key is refused as insecure-secret-file; missing key as private-key-unreadable.
    const symlinkKey = join(ws.dir, "key-link.pem");
    symlinkSync(ws.privateKeyFile, symlinkKey);
    const linkResult = await renewGithubInstallationToken(
      { ...ws.config, privateKeyFile: symlinkKey },
      {
        fetch: async () => {
          throw new Error("should not call GitHub");
        },
        nowMs: () => t0 + 900_000,
      },
    );
    expect(linkResult.ok).toBe(false);
    if (linkResult.ok) throw new Error("expected symlink refusal");
    expect(linkResult.alarm.reason).toBe("insecure-secret-file");

    const missingResult = await renewGithubInstallationToken(
      { ...ws.config, privateKeyFile: join(ws.dir, "absent.pem") },
      {
        fetch: async () => {
          throw new Error("should not call GitHub");
        },
        nowMs: () => t0 + 900_000,
      },
    );
    expect(missingResult.ok).toBe(false);
    if (missingResult.ok) throw new Error("expected missing key refusal");
    expect(missingResult.alarm.reason).toBe("private-key-unreadable");

    // Corrupt state file surfaces stateCorrupt on alarm, and a failing real alarmCommand records its exit code.
    writeFileSync(ws.stateFile, "{corrupt", { mode: 0o600 });
    const corruptAndExit = await renewGithubInstallationToken(
      {
        ...ws.config,
        privateKeyFile: join(ws.dir, "absent.pem"),
        alarmCommand: [process.execPath, "-e", "process.exitCode = 7"],
      },
      {
        fetch: async () => {
          throw new Error("should not call GitHub");
        },
        nowMs: () => t0 + 900_000,
      },
    );
    expect(corruptAndExit.ok).toBe(false);
    if (corruptAndExit.ok) throw new Error("expected failure");
    expect(corruptAndExit.alarm.stateCorrupt).toBe(true);
    expect(corruptAndExit.alarm.alarmCommandFailed).toBe(true);
    expect(corruptAndExit.alarm.alarmCommandExitCode).toBe(7);
  });
});
