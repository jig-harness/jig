/**
 * A throwaway host for the procedure tests: a grants file, a machine file, a
 * credential command, an attempts store and a ledger under one temporary
 * directory, and a loopback server that answers as the judge's provider
 * does. Nothing here reads or writes this machine's own.
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase } from "../../plugin/shared/records/db.ts";
import { currentMs, isoFromMs } from "../../plugin/shared/time.ts";
import { dump } from "../../plugin/shared/yaml.ts";
import type { AuthorityRequest, GrantSources } from "./grants.ts";

export const REPOSITORY = "example/app";
export const INSTANCE = "service-tests";
export const MODEL = "example-model-1";
export const REVISION = "0123456789abcdef0123456789abcdef01234567";

/** The grants file as a test edits it before it is written. */
export interface GrantsDoc {
  [extra: string]: unknown;
  version: unknown;
  repositories: Record<
    string,
    {
      [extra: string]: unknown;
      allowed_providers: unknown;
      revision: unknown;
      recorded_at: unknown;
      instances: Record<
        string,
        {
          [extra: string]: unknown;
          access: unknown;
          profile: unknown;
          destination: unknown;
          limits?: unknown;
        }
      >;
    }
  >;
  profiles: Record<
    string,
    {
      [extra: string]: unknown;
      account: unknown;
      model: unknown;
      effort: unknown;
      destination: unknown;
    }
  >;
}

/** The machine file as a test edits it before it is written. */
export interface MachineDoc {
  [extra: string]: unknown;
  accounts: Record<string, unknown>[];
}

export interface TestHost {
  dir: string;
  store: string;
  ledger: string;
  /** A credential assembled for this host alone. */
  secret: string;
  sources: GrantSources;
  request: AuthorityRequest;
  /** Write the grants file, after `change` has edited a whole valid one. */
  grant(change?: (doc: GrantsDoc) => void): void;
  /** Write the machine file, after `change` has edited a whole valid one. */
  machine(change?: (doc: MachineDoc) => void): void;
  /** Replace what the credential command runs before it prints the credential. */
  onCredential(script: string): void;
  cleanup(): void;
}

/** A valid grants document; `at` is when its policy copy was recorded. */
function grantsDoc(at: number): GrantsDoc {
  return {
    version: 1,
    repositories: {
      [REPOSITORY]: {
        allowed_providers: ["anthropic"],
        revision: REVISION,
        recorded_at: isoFromMs(at),
        instances: {
          [INSTANCE]: {
            access: ["snapshot.read", "judge.send"],
            profile: "investigator",
            destination: "local",
          },
        },
      },
    },
    profiles: {
      investigator: {
        account: "judge",
        model: MODEL,
        effort: "medium",
        destination: "127.0.0.1",
      },
    },
  };
}

/** A valid machine document whose one account reaches `url`. */
function machineDoc(dir: string, url: string): MachineDoc {
  return {
    credential_command: [join(dir, "credential")],
    provider_hosts: { anthropic: ["127.0.0.1"] },
    accounts: [
      {
        name: "judge",
        kind: "provider",
        harness: "claude-code",
        provider: "anthropic",
        base_url: url,
        credential: "op://example/judge/credential",
        config_dir: join(dir, "account"),
        spend_cap: { daily: "5.00", timezone: "UTC" },
        models: [{ id: MODEL, price: { input: "4.00", output: "20.00" } }],
      },
    ],
  };
}

/** A host under a new temporary directory whose account reaches `url`, with its grants and machine file written. */
export function testHost(url = "http://127.0.0.1:9"): TestHost {
  const dir = mkdtempSync(join(tmpdir(), "procedures-"));
  const secret = ["example", "judge", crypto.randomUUID()].join("-");
  const grantsFile = join(dir, "procedures", "host.yaml");
  const machineFile = join(dir, "dispatch.yaml");
  const command = join(dir, "credential");
  const store = join(dir, "procedures", "attempts.sqlite");
  const ledger = join(dir, "ledger.sqlite");
  mkdirSync(join(dir, "procedures"), { mode: 0o700 });
  mkdirSync(join(dir, "account"), { mode: 0o700 });
  const host: TestHost = {
    dir,
    store,
    ledger,
    secret,
    sources: { grantsFile, machineFile, now: currentMs },
    request: {
      repository: REPOSITORY,
      instance: INSTANCE,
      access: ["snapshot.read", "judge.send"],
      limits: {},
    },
    grant(change) {
      const doc = grantsDoc(currentMs() - 60_000);
      change?.(doc);
      writeFileSync(grantsFile, dump(doc), { mode: 0o600 });
    },
    machine(change) {
      const doc = machineDoc(dir, url);
      change?.(doc);
      writeFileSync(machineFile, dump(doc), { mode: 0o600 });
    },
    onCredential(script) {
      writeFileSync(command, `#!/bin/sh\n${script}\nprintf '%s' '${secret}'\n`);
      chmodSync(command, 0o700);
    },
    cleanup() {
      closeDatabase(store);
      closeDatabase(ledger);
      rmSync(dir, { recursive: true, force: true });
    },
  };
  host.grant();
  host.machine();
  host.onCredential("");
  return host;
}
