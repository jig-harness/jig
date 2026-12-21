// Scope: the public subset of local runner quota readings.
import type {
  AccountBudget,
  AccountBudgetProvider,
} from "@jig/protocol/contract";
import type { Runner } from "./config.ts";
import { activeWindows, type Look } from "./quotas.ts";

const providers: Record<Runner["kind"], AccountBudgetProvider> = {
  claude: "anthropic",
  codex: "openai",
  antigravity: "google",
  opencode: "opencode",
};
const windowNames = ["short", "weekly"] as const;

export function accountBudgets(runners: readonly Runner[]) {
  const reads = new Map<
    Runner,
    { windows: AccountBudget["windows"]; atMs: number }
  >();
  return {
    remember(runner: Runner, look: Look, nowMs: number) {
      if (
        runner.baseUrl ||
        runner.account?.provider === "openscale" ||
        runner.account?.provider === "melious"
      )
        return;
      const observed = activeWindows(look.windows, nowMs);
      if (observed.length === 0) {
        reads.delete(runner);
        return;
      }
      const windows = windowNames.flatMap((name) => {
        const window = observed.find((entry) => entry.name === name);
        const reservePercent = runner.reserve?.[name] ?? null;
        return window || reservePercent !== null
          ? [
              {
                name,
                reservePercent,
                usedPercent: window ? Math.min(100, window.usedPercent) : null,
                resetsAtMs: window?.resetsAtMs ?? null,
              },
            ]
          : [];
      });
      reads.set(runner, { windows, atMs: nowMs });
    },
    report(whenLimited: (runner: Runner) => number | null): AccountBudget[] {
      return runners.map((runner, index) => {
        const { account, kind, baseUrl, reserve } = runner;
        const read = reads.get(runner);
        const safeRunnerName = /^[A-Za-z][A-Za-z0-9 -]{0,47}$/.test(runner.name)
          ? runner.name
          : `Account ${index + 1}`;
        return {
          name: account?.name ?? safeRunnerName,
          provider: account?.provider ?? (baseUrl ? "other" : providers[kind]),
          shared: account?.shared ?? false,
          readAtMs: read?.atMs ?? null,
          windows:
            read?.windows ??
            windowNames.flatMap((name) =>
              reserve?.[name] === undefined
                ? []
                : [
                    {
                      name,
                      usedPercent: null,
                      resetsAtMs: null,
                      reservePercent: reserve[name],
                    },
                  ],
            ),
          limitUntilMs: whenLimited(runner),
        };
      });
    },
  };
}
