import type {
  AccountBudget,
  AccountBudgetWindow,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import { currentReading } from "./account-pace.ts";
import { h, paint } from "./dom.ts";
import { age } from "./health-model.ts";
import { utcText } from "./wall-time.ts";

const MAX_DATE_MS = 8_640_000_000_000_000;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
const providers: Record<AccountBudget["provider"], string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  openscale: "OpenScale",
  melious: "Melious",
  opencode: "OpenCode",
  other: "Other provider",
};

const unread = new Map<string, readonly [short: string, long: string]>([
  [
    "no-limit-published",
    ["No limit to show", "The provider does not publish usage figures."],
  ],
  [
    "not-permitted",
    [
      "Usage unavailable",
      "Work can go on. Ask the machine administrator to configure a full sign-in for usage readings.",
    ],
  ],
  ["read-failed", ["Usage unavailable", "Jig will try to read usage again."]],
  [
    "not-read-yet",
    ["Not read yet", "Jig has yet to read usage for this account."],
  ],
  [
    "access-expired",
    [
      "Usage out of date",
      "Work can go on. Start Claude Code using the full sign-in configured for usage on this machine. Jig reads usage again after Claude Code renews that session.",
    ],
  ],
]);

const signInInstructions: Partial<Record<AccountBudget["provider"], string>> = {
  anthropic:
    "On the machine, open Claude Code with the profile configured for this account and run /login. If Jig uses a setup token to start work, run claude setup-token and replace that token in the configured sign-in.",
  openai:
    "On the machine, run codex login with CODEX_HOME set to the directory configured for this account.",
  google:
    "On the machine, run agy login with HOME set to the Antigravity profile configured for this account.",
};

function whyUnread({ provider, noReading = "" }: AccountBudget) {
  if (noReading === "sign-in-ended")
    return [
      "Sign in again",
      signInInstructions[provider] ??
        "On the machine, renew the sign-in configured for this account.",
    ] as const;
  if (provider === "openscale" && noReading === "no-limit-published")
    return [
      "No limit to show",
      "This flat plan limits how many agents can run at once.",
    ] as const;
  return (
    unread.get(noReading) ??
    (["Not reported", "Usage figures are unavailable."] as const)
  );
}

function timeUntil(atMs: number, now: number): string {
  const minutes = Math.max(1, Math.ceil((atMs - now) / 60_000));
  if (minutes < 60) return relative.format(minutes, "minute");
  const hours = Math.ceil(minutes / 60);
  return hours < 24
    ? relative.format(hours, "hour")
    : relative.format(Math.ceil(hours / 24), "day");
}

const localDate = new Intl.DateTimeFormat(undefined, { dateStyle: "short" });
const dayWord = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const clockTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function resetTime(atMs: number | null, now: number, compact = false) {
  if (atMs === null || atMs > MAX_DATE_MS)
    return h("span", "muted", "Reset unknown");
  const sameDay = localDate.format(atMs) === localDate.format(now);
  const day = sameDay ? "Today" : dayWord.format(atMs);
  const label =
    atMs <= now ? "Reset passed" : `Resets ${day} ${clockTime.format(atMs)}`;
  const full =
    atMs <= now
      ? `Reset was due ${dateTime.format(atMs)}`
      : `Resets ${dateTime.format(atMs)}`;
  const time = h("time", "budget-reset", compact ? label : full);
  time.dateTime = utcText(atMs);
  time.title = full;
  if (compact) time.setAttribute("aria-label", full);
  return time;
}

function used(window: AccountBudgetWindow | undefined): number {
  return window?.usedPercent ?? -1;
}

function fullest({ windows }: AccountBudget) {
  return windows
    .filter(({ applies }) => applies !== false)
    .toSorted((a, b) => used(b) - used(a))[0];
}

const isLimited = ({ limitUntilMs }: AccountBudget, now: number) =>
  limitUntilMs !== null && limitUntilMs > now;

function remaining(account: AccountBudget, now: number, stale: boolean) {
  if (account.noReading === "sign-in-ended")
    return h("span", "muted budget-usage", whyUnread(account)[0]);
  if (isLimited(account, now))
    return h("span", "budget-usage budget-limit", "Limit reached");
  const window = fullest(account);
  if (window?.usedPercent == null)
    return h("span", "muted budget-usage", whyUnread(account)[0]);
  const left = `${Math.round(100 - window.usedPercent)}% left`;
  if (stale) return h("span", "muted budget-usage", `Was ${left}`);
  const gauge = h("meter");
  gauge.min = 0;
  gauge.max = 100;
  gauge.value = window.usedPercent;
  gauge.setAttribute(
    "aria-label",
    window.name === "weekly"
      ? "Share used of the weekly limit"
      : "Share used of the short limit",
  );
  return h(
    "span",
    "budget-usage",
    gauge,
    h(
      "span",
      "",
      window.name === "weekly" ? `${left} this week` : `${left} · short`,
    ),
  );
}

function windowDetail(
  window: AccountBudgetWindow,
  now: number,
  stale: boolean,
) {
  const { usedPercent, reservePercent, resetsAtMs } = window;
  return h(
    "li",
    "budget-window",
    h(
      "strong",
      "",
      window.name === "weekly"
        ? "Weekly limit"
        : window.group
          ? "Five-hour limit"
          : "Short limit",
    ),
    h(
      "span",
      "",
      usedPercent === null
        ? "Not reported"
        : `${stale ? "Was " : ""}${Math.round(100 - usedPercent)}% left`,
    ),
    resetTime(resetsAtMs, now),
    reservePercent !== null &&
      h(
        "div",
        "muted",
        `Jig keeps ${reservePercent}% in reserve for other work.`,
      ),
  );
}

function windowDetails(account: AccountBudget, now: number, stale: boolean) {
  const labels = {
    gemini: "Gemini models",
    "claude-gpt": "Claude and GPT models",
  };
  return [...Map.groupBy(account.windows, (window) => window.group)].flatMap(
    ([group, windows]) => [
      ...(group ? [h("h3", "", labels[group])] : []),
      h(
        "ul",
        "budget-windows",
        ...windows.map((entry) => windowDetail(entry, now, stale)),
      ),
    ],
  );
}

function readingAge(account: AccountBudget, now: number, stale: boolean) {
  if (account.readAtMs === null) return undefined;
  const elapsed = age(account.readAtMs, now);
  return h(
    "p",
    "",
    stale ? `Usage was last read ${elapsed} ago.` : `Read ${elapsed} ago.`,
  );
}

function budgetTiming(account: AccountBudget, now: number, stale: boolean) {
  const limited = isLimited(account, now);
  if (stale && account.readAtMs !== null && !limited)
    return h("small", "", `${age(account.readAtMs, now)} old`);
  if (limited) return resetTime(account.limitUntilMs, now, true);
  const window = fullest(account);
  if (window?.usedPercent != null)
    return resetTime(window.resetsAtMs, now, true);
  return undefined;
}

function budgetHold(account: AccountBudget, now: number) {
  const until = account.limitUntilMs;
  if (until === null || until <= now || until > MAX_DATE_MS) return undefined;
  return h(
    "p",
    "",
    "Limit reached until ",
    h("time", "", dateTime.format(until)),
  );
}

function budgetRow(
  account: AccountBudget,
  now: number,
  key: string,
  open: boolean,
) {
  const window = fullest(account);
  const hasFigure = window?.usedPercent != null;
  const interrupted =
    account.noReading === "access-expired" ||
    account.noReading === "sign-in-ended";
  const stale =
    interrupted ||
    (account.readAtMs !== null && !currentReading(account.readAtMs, now));
  const detail = h("details", "account-budget");
  detail.dataset.account = key;
  detail.open = open;
  const summary = h(
    "summary",
    "",
    h("span", "budget-name", account.name),
    remaining(account, now, stale),
    h("span", "budget-timing", budgetTiming(account, now, stale)),
  );
  summary.dataset.focus = key;
  detail.append(
    summary,
    h(
      "div",
      "",
      h(
        "p",
        "muted",
        providers[account.provider],
        account.shared ? " · Shared account" : "",
      ),
      account.models?.length &&
        h("p", "", `Models: ${account.models.join(", ")}`),
      readingAge(account, now, stale),
      (interrupted || !hasFigure) && h("p", "", whyUnread(account)[1]),
      budgetHold(account, now),
      ...windowDetails(account, now, stale),
    ),
  );
  return detail;
}

function repoPhrase(repositories: readonly string[]): string {
  if (repositories.length === 1) return ` in ${repositories[0]}`;
  if (repositories.length === 2)
    return ` in ${repositories[0]} and ${repositories[1]}`;
  return repositories.length > 2
    ? ` in ${repositories.length} repositories`
    : "";
}

function accountPhrase(accounts: readonly string[] | undefined): string {
  if (!accounts?.length) return "account limits";
  if (accounts.length === 1) return accounts[0] ?? "account limits";
  if (accounts.length === 2) return `${accounts[0]} and ${accounts[1]}`;
  return `${accounts[0]} and ${accounts.length - 1} other accounts`;
}

function waitBanner(
  health: ViewerHealthSummary | undefined,
  now: number,
): string | undefined {
  const until = health?.capacityWaitUntilMs ?? 0;
  if (until <= now) return undefined;
  const when = timeUntil(until, now);
  const detail = health?.capacityWait;
  if (!detail) return `Work waits for capacity. Earliest reset ${when}.`;
  const { items, repositories, accounts } = detail;
  const count = `${items} ${items === 1 ? "item" : "items"}`;
  const verb = items === 1 ? "waits" : "wait";
  const timing = accounts?.length === 1 ? when : `earliest ${when}`;
  return `${count}${repoPhrase(repositories)} ${verb} for ${accountPhrase(accounts)} to reset (${timing}).`;
}

export function paintAccountBudgets(
  node: HTMLElement,
  health: ViewerHealthSummary | undefined,
  showAccounts: boolean,
  now: number,
) {
  const accounts = showAccounts ? health?.accounts : undefined;
  const banner = waitBanner(health, now);
  const waiting = banner ? h("p", "notice", banner) : undefined;
  if (!accounts?.length) {
    paint(node, waiting ? [waiting] : []);
    node.hidden = !waiting;
    return;
  }
  node.hidden = false;
  const open = new Set(
    [...node.querySelectorAll<HTMLDetailsElement>("details[open]")].map(
      (row) => row.dataset.account,
    ),
  );
  const counts = new Map<string, number>();
  const ordered = accounts
    .map((account) => {
      const name = `${account.provider}-${account.name}`;
      const occurrence = (counts.get(name) ?? 0) + 1;
      counts.set(name, occurrence);
      return { account, key: `budget-${name}-${occurrence}` };
    })
    .sort(
      (a, b) =>
        Number(isLimited(b.account, now)) - Number(isLimited(a.account, now)) ||
        used(fullest(b.account)) - used(fullest(a.account)) ||
        a.account.name.localeCompare(b.account.name),
    );
  const rows = ordered.map(({ account, key }) =>
    budgetRow(account, now, key, open.has(key)),
  );
  paint(node, [
    h("h2", "", "Accounts"),
    ...(waiting ? [waiting] : []),
    ...rows,
  ]);
}
