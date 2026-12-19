/** A tick checks a standing provider credential need without starting a model. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { openSecretScope } from "../../shared/credentials.ts";
import {
  credentialKey,
  type BudgetGovernor,
  defaultGovernor,
  isRateLimited,
} from "../../shared/outbound/budget.ts";
import {
  type Attempt,
  recordAttempt,
} from "../../shared/outbound/record-attempt.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot, type TickReceipt } from "../receipts.ts";
import {
  providerSignInNeeded,
  recordAccountSignInSuccess,
} from "./account-startup.ts";
import { credentialEnvOf } from "../../shared/machine-file/credential-env.ts";
import {
  type CredentialCheck,
  FIRST_RECHECK_MS,
  LAST_RECHECK_MS,
  settleCredentialCheck,
  takeCredentialCheck,
} from "./credential-state.ts";
import type { MachineAccount, MachineConfig } from "./machine-config.ts";
import {
  type CredentialCode,
  resolveCredential,
} from "./provider-credential.ts";
import { clearCredentialWalls } from "./walls.ts";

type CheckResult =
  | CredentialCode
  | "resolved"
  | "still-refused"
  | "cleared"
  | "superseded"
  | "rate-limited";

export type CredentialCheckReport = { account: string; outcome: CheckResult };

type RecheckHost = Pick<
  MachineConfig,
  "accounts" | "credentials" | "runtime" | "process"
>;

/** The shared command is the quota boundary: accounts do not each get a vault retry budget. */
const SYSTEM = "credential-command";

interface CheckOptions {
  root?: string;
  clock?: () => number;
  deadlineMs?: number | undefined;
  checkouts?: readonly string[];
  governor?: BudgetGovernor;
  record?: Parameters<typeof recordAttempt>[3];
}

type Retest = Extract<CredentialCheck, { kind: "retest" }>;
type ProviderAccount = MachineAccount & {
  provider: NonNullable<MachineAccount["provider"]>;
};

interface RetestContext {
  root: string;
  clock: () => number;
  machine: RecheckHost;
  budgetKey: string;
  checkouts: readonly string[];
  governor?: BudgetGovernor;
  record?: CheckOptions["record"];
}

const outboundFailure = {
  "credential-command": "invalid",
  "credential-rate-limited": "rate-limited",
  unreachable: "unreachable",
} as const;

/** The shared budget may stop an attempt before the command starts. */
async function admitRetest(
  governor: BudgetGovernor,
  observation: Attempt,
  record: CheckOptions["record"],
): Promise<{ sentAt: number } | { deferUntil: number }> {
  try {
    return {
      sentAt: governor.admit(SYSTEM, observation.credential, { reserve: null }),
    };
  } catch (error) {
    if (!isRateLimited(error)) throw error;
    await recordAttempt(
      { ...observation, requests: 0, cost: 0 },
      async () => error,
      () => "rate-limited",
      record,
    );
    return { deferUntil: error.resetAt };
  }
}

function settledOutcome(applied: boolean, outcome: CheckResult): CheckResult {
  return applied ? outcome : "superseded";
}

/** Resolve one reference and keep only the safe result of the attempt. */
async function retestCredential(
  account: ProviderAccount,
  check: Retest,
  context: RetestContext,
): Promise<CheckResult> {
  const { root, clock, machine, budgetKey, record, checkouts } = context;
  const governor = context.governor ?? defaultGovernor();
  const observation: Attempt = {
    system: SYSTEM,
    credential: budgetKey,
    operation: "credential-retest",
    requests: 1,
    cost: 1,
    unit: "requests",
    estimated: false,
  };
  const admitted = await admitRetest(governor, observation, record);
  if ("deferUntil" in admitted) {
    return settledOutcome(
      settleCredentialCheck(account, check, admitted, clock(), root),
      "rate-limited",
    );
  }

  const release = openSecretScope(`credential-retest:${check.lease}`);
  try {
    const result = await recordAttempt(
      observation,
      () =>
        resolveCredential(
          machine.credentials,
          account.provider.credential,
          credentialEnvOf(machine),
          checkouts,
        ),
      (answer) => (answer.ok ? null : outboundFailure[answer.failure.code]),
      record,
    );
    if (!result.ok) {
      if (result.failure.code === "credential-rate-limited")
        governor.observe(
          budgetKey,
          {
            unnamedRefusal: {
              floorMs: FIRST_RECHECK_MS,
              capMs: LAST_RECHECK_MS,
            },
            why: "the credential command reported a rate limit",
          },
          admitted.sentAt,
          null,
        );
      return settledOutcome(
        settleCredentialCheck(account, check, result.failure, clock(), root),
        result.failure.code,
      );
    }
    governor.observe(budgetKey, {}, admitted.sentAt, null);
    const providerRefused = providerSignInNeeded(account, root);
    return settledOutcome(
      settleCredentialCheck(
        account,
        check,
        { resolved: true, providerRefused },
        clock(),
        root,
      ),
      providerRefused ? "still-refused" : "resolved",
    );
  } finally {
    release();
  }
}

function providerAccount(account: MachineAccount): account is ProviderAccount {
  return account.provider !== undefined;
}

/** Apply host requests and due checks. Report only checks and clear requests actually taken. */
export async function recheckCredentials(
  machine: RecheckHost,
  options: CheckOptions = {},
): Promise<CredentialCheckReport[]> {
  if (machine.credentials?.credentialCommand == null) return [];
  const credentials = {
    ...machine.credentials,
    credentialTimeoutMs: Math.min(
      machine.credentials.credentialTimeoutMs,
      30_000,
    ),
  };
  const root = options.root ?? stateRoot();
  const clock = options.clock ?? currentMs;
  const context: RetestContext = {
    ...options,
    root,
    clock,
    machine: { ...machine, credentials },
    checkouts: options.checkouts ?? [],
    budgetKey: credentialKey(
      SYSTEM,
      JSON.stringify(credentials.credentialCommand),
    ),
  };
  const deadlineMs = options.deadlineMs ?? Infinity;
  // Match resolveCredential's whole-second timeout and leave time for process cleanup.
  const timeoutMs =
    Math.max(1000, Math.ceil(credentials.credentialTimeoutMs / 1000) * 1000) +
    3000;
  const reports: CredentialCheckReport[] = [];
  for (const account of machine.accounts.filter(providerAccount)) {
    const began = clock();
    const check = takeCredentialCheck(
      account,
      providerSignInNeeded(account, root),
      began,
      timeoutMs,
      root,
      () => {
        clearCredentialWalls(account, began, root);
        recordAccountSignInSuccess(account, isoFromMs(began), root);
      },
      began + timeoutMs < deadlineMs,
    );
    if (check === null) continue;
    const outcome =
      check.kind === "clear"
        ? "cleared"
        : await retestCredential(account, check, context);
    reports.push({ account: account.name, outcome });
  }
  return reports;
}

/** Include every enclosing checkout. A linked worktree's .git file is a boundary too. */
function* invokingCheckouts(): Generator<string> {
  let directory = process.cwd();
  for (;;) {
    if (existsSync(join(directory, ".git"))) yield directory;
    const parent = dirname(directory);
    if (parent === directory) return;
    directory = parent;
  }
}

/** Applying ticks settle local requests before building their admission table. */
export async function credentialCheckReport(
  options: { machine?: MachineConfig | null; apply?: boolean; repos: string[] },
  deadlineMs: number | undefined,
): Promise<Pick<TickReceipt, "credentialChecks">> {
  if (options.apply !== true || options.machine == null) return {};
  const checkouts = new Set([
    ...invokingCheckouts(),
    ...options.repos,
    ...options.machine.repositories.map(({ path }) => path),
  ]);
  const checks = await recheckCredentials(options.machine, {
    deadlineMs,
    checkouts: [...checkouts],
  });
  return checks.length === 0 ? {} : { credentialChecks: checks };
}
