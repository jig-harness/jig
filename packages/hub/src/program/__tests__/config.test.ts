import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAdministration, readConfig } from "../config.ts";

test("start keeps the operator connection out of the configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-config-"));
  try {
    const url = "postgres://operator-marker@127.0.0.1:1/jig_hub_test";
    const files = {
      signingKeyFile: join(dir, "signer"),
      recoveryUrlFile: join(dir, "writer"),
      recoveryOperatorUrlFile: join(dir, "operator"),
      frontSecretFile: join(dir, "front"),
    };
    writeFileSync(
      files.signingKeyFile,
      generateKeyPairSync("ed25519").privateKey.export({
        type: "pkcs8",
        format: "pem",
      }),
      { mode: 0o600 },
    );
    writeFileSync(files.recoveryUrlFile, url.replace("operator", "writer"), {
      mode: 0o600,
    });
    writeFileSync(files.recoveryOperatorUrlFile, url, { mode: 0o600 });
    writeFileSync(files.frontSecretFile, "f".repeat(32), { mode: 0o600 });
    const loopback = { hostname: "127.0.0.1", port: 0 };
    writeFileSync(
      join(dir, "hub.json"),
      JSON.stringify({
        instanceId: "hub",
        generation: 1,
        databasePath: join(dir, "hub.sqlite"),
        ...files,
        authMode: "front",
        dashboardOrigin: "http://viewer.test",
        listeners: { webhooks: loopback, feed: loopback, host: loopback },
        shutdownMs: 1000,
        expectedPackageDigest: "a".repeat(64),
        compatiblePackageDigests: ["d".repeat(64)],
        expectedManifestDigest: "b".repeat(64),
        relayPath: dir,
        expectedRelayDigest: "c".repeat(64),
      }),
    );
    const config = readConfig(join(dir, "hub.json"), "start");
    expect(JSON.stringify(Object.entries(config))).not.toContain(
      "operator-marker",
    );
    if ("logPath" in config.recovery) throw new Error("not in PostgreSQL");
    expect(config.recovery.readOperatorUrl()).toBe(url);
    // Paths are validated even where provisioning opens no secret.
    const text = readFileSync(join(dir, "hub.json"), "utf8");
    writeFileSync(
      join(dir, "relative.json"),
      text.replace(files.recoveryUrlFile, "relative/writer"),
    );
    expect(() => readConfig(join(dir, "relative.json"), "provision")).toThrow();
    expect(readConfig(join(dir, "hub.json"), "provision").storage).toEqual(
      config.storage,
    );

    // A breaker entry of no source is refused with the file, so a start with
    // one never fences the running Hub.
    const declare = (key: string) => () => {
      const sources = {
        github: {
          callsPerHour: 100,
          webhookSecretFiles: [join(dir, "webhook")],
          tokenFile: join(dir, "token"),
          repositories: [
            {
              owner: "example",
              ownerId: "7",
              name: "repo",
              repositoryId: "11",
            },
          ],
        },
        breakers: [{ key, safeCheck: false }],
      };
      writeFileSync(
        join(dir, "breakers.json"),
        JSON.stringify({ ...JSON.parse(text), sources }),
      );
      return readConfig(join(dir, "breakers.json"), "provision");
    };
    expect(declare("github-deliveries")).not.toThrow();
    expect(declare("no-such-key")).toThrow(
      "sources.breakers names a key this Hub does not register",
    );

    // The log is a file or in PostgreSQL, never both and never neither.
    const { recoveryUrlFile, recoveryOperatorUrlFile, ...neither } =
      JSON.parse(text);
    const read = (fields: object) => {
      writeFileSync(join(dir, "log.json"), JSON.stringify(fields));
      return readConfig(join(dir, "log.json"), "start").recovery;
    };
    const recoveryLogPath = join(dir, "log.sqlite");
    const recoveryCopyPath = join(dir, "copy.sqlite");
    expect(read({ ...neither, recoveryLogPath })).toEqual({
      logPath: recoveryLogPath,
    });
    expect(read({ ...neither, recoveryLogPath, recoveryCopyPath })).toEqual({
      logPath: recoveryLogPath,
      copyPath: recoveryCopyPath,
    });
    for (const fields of [
      neither,
      { ...neither, recoveryUrlFile },
      { ...neither, recoveryLogPath: "relative/log.sqlite" },
      { ...neither, recoveryLogPath, recoveryCopyPath: recoveryLogPath },
      { ...neither, recoveryLogPath, recoveryCopyPath: "relative/copy.sqlite" },
      { ...neither, recoveryCopyPath },
      {
        ...neither,
        recoveryCopyPath,
        recoveryUrlFile,
        recoveryOperatorUrlFile,
      },
      { ...neither, recoveryLogPath, recoveryUrlFile, recoveryOperatorUrlFile },
      { ...neither, recoveryLogPath, recoveryOperatorUrlFile },
      { ...neither, recoveryLogPath, serviceWorker: "off" },
    ])
      expect(() => read(fields)).toThrow();

    // The database too is a file or in PostgreSQL, and then the Hub needs a
    // place for its own files.
    const { databasePath, ...without } = JSON.parse(text);
    const databaseUrlFile = join(dir, "database");
    writeFileSync(databaseUrlFile, `${url}\n`, { mode: 0o600 });
    const statePath = join(dir, "state");
    const stored = (fields: object) => {
      const file = join(dir, "database.json");
      writeFileSync(file, JSON.stringify(fields));
      const { storage } = readConfig(file, "start");
      expect(readConfig(file, "provision").storage).toEqual(storage);
      return storage;
    };
    expect(stored({ ...without, databaseUrlFile, statePath })).toMatchObject({
      databasePath: statePath,
      postgres: { url },
    });
    expect(stored({ ...without, databasePath }).postgres).toBe(undefined);
    // Another account may ask the running Hub, and may not read its secrets.
    const asked = (fields: object) => {
      const file = join(dir, "asked.json");
      writeFileSync(file, JSON.stringify(fields));
      return readAdministration(file).storage;
    };
    const instance = { instanceId: "hub" };
    chmodSync(databaseUrlFile, 0);
    expect(asked({ ...without, databaseUrlFile, statePath })).toEqual({
      databasePath: statePath,
      instance,
    });
    chmodSync(databaseUrlFile, 0o600);
    expect(asked({ ...without, databasePath })).toEqual({
      databasePath,
      instance,
    });
    for (const fields of [
      without,
      { ...without, databaseUrlFile },
      { ...without, databasePath: "relative/hub" },
      { ...without, databasePath, instanceId: "" },
    ])
      expect(() => asked(fields)).toThrow();
    for (const fields of [
      without,
      { ...without, databaseUrlFile },
      { ...without, statePath },
      { ...without, databasePath, databaseUrlFile, statePath },
      { ...without, databasePath, statePath },
      { ...without, databaseUrlFile: "relative/url", statePath },
      { ...without, databaseUrlFile, statePath: "relative/state" },
    ])
      expect(() => stored(fields)).toThrow();
    writeFileSync(databaseUrlFile, "mysql://127.0.0.1/hub");
    expect(() => stored({ ...without, databaseUrlFile, statePath })).toThrow();
    expect(config.server.serviceWorker).toBe(true);
    writeFileSync(
      join(dir, "sw-off.json"),
      JSON.stringify({ ...JSON.parse(text), serviceWorker: false }),
    );
    expect(
      readConfig(join(dir, "sw-off.json"), "start").server.serviceWorker,
    ).toBe(false);
    const questions = (agentQuestions: unknown) => {
      const file = join(dir, "questions.json");
      writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(text), agentQuestions }),
      );
      return readConfig(file, "start").agentQuestions;
    };
    for (const invalid of ["true", 1, null, [], {}])
      expect(() => questions(invalid)).toThrow("Invalid agentQuestions");
    expect(config.agentQuestions).toBe(false);
    expect(questions(false)).toBe(false);
    expect(questions(true)).toBe(true);
    const claimKeys = (sourceInstanceClaimKeys: unknown) => {
      const file = join(dir, "claim-keys.json");
      writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(text), sourceInstanceClaimKeys }),
      );
      return readConfig(file, "start").storage.sourceInstanceClaimKeys;
    };
    for (const invalid of ["true", 1, null, [], {}])
      expect(() => claimKeys(invalid)).toThrow(
        "Invalid sourceInstanceClaimKeys",
      );
    expect(config.storage.sourceInstanceClaimKeys).toBe(false);
    expect(claimKeys(false)).toBe(false);
    expect(claimKeys(true)).toBe(true);
    const term = (fields: object) => {
      writeFileSync(
        join(dir, "term.json"),
        JSON.stringify({ ...JSON.parse(text), ...fields }),
      );
      return readConfig(join(dir, "term.json"), "provision").pushFrontTermDays;
    };
    expect(term({})).toBe(7);
    expect(term({ pushFrontTermDays: 30 })).toBe(30);
    // A Hub that trusts no front lets no device keep notices through one.
    const { frontSecretFile, ...own } = JSON.parse(text);
    writeFileSync(
      join(dir, "own.json"),
      JSON.stringify({
        ...own,
        authMode: "hub",
        listeners: { ...own.listeners, auth: loopback },
      }),
    );
    expect(frontSecretFile).toBeString();
    expect(
      readConfig(join(dir, "own.json"), "provision").pushFrontTermDays,
    ).toBe(0);
    for (const pushFrontTermDays of [0, 31, 1.5, "7", null])
      expect(() => term({ pushFrontTermDays })).toThrow();
    writeFileSync(
      join(dir, "leads.json"),
      JSON.stringify({
        ...JSON.parse(text),
        runOutWarning: { accountHours: 2 },
      }),
    );
    expect(
      readConfig(join(dir, "leads.json"), "provision").runOutLeads,
    ).toEqual({ diskMs: 24 * 3_600_000, accountMs: 2 * 3_600_000 });
    const rate = (fields: object) => {
      writeFileSync(
        join(dir, "rate.json"),
        JSON.stringify({ ...JSON.parse(text), ...fields }),
      );
      return readConfig(join(dir, "rate.json"), "provision")
        .backupBytesPerSecond;
    };
    const mib = 1024 * 1024;
    expect(rate({})).toBe(100 * mib);
    expect(rate({ backupMiBPerSecond: 25 })).toBe(25 * mib);
    for (const backupMiBPerSecond of [0, -1, 1.5, "100", null, 10_001])
      expect(() => rate({ backupMiBPerSecond })).toThrow();
    // Without a payer in the file the store hears of no rule at all.
    const paying = (extra: object) => {
      writeFileSync(
        join(dir, "payer.json"),
        JSON.stringify({ ...JSON.parse(text), ...extra }),
      );
      return readConfig(join(dir, "payer.json"), "provision").storage;
    };
    expect(paying({})).not.toHaveProperty("payingAccounts");
    const payer = { name: "acme", accounts: ["Cedar"] };
    expect(paying({ payer })).toHaveProperty("payingAccounts", {
      own: new Set(["Cedar"]),
      standIns: new Set(),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
