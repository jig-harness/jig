import type {
  AccountBudget,
  AccountBudgetWindow,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import { h, paint } from "./dom.ts";
import { age } from "./health-model.ts";
import { utcText } from "./wall-time.ts";

const STALE_MS = 5 * 60_000;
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

/** Why there is no figure: a few words for the row, a sentence for the detail. */
const unread = new Map<string, readonly [short: string, long: string]>([
  [
    "no-limit-published",
    ["No limit to show", "The provider does not say how much is used."],
  ],
  [
    "not-permitted",
    [
      "Can’t be read",
      "This sign-in may start work but not read its usage. An administrator has to give the host a full sign-in to this account.",
    ],
  ],
  [
    "sign-in-ended",
    ["Sign in again", "The sign-in has ended. Sign in again on the host."],
  ],
  [
    "read-failed",
    [
      "No answer",
      "The provider gave no figure the last time. The host asks again by itself.",
    ],
  ],
  ["not-read-yet", ["Not read yet", "The host has not read this account yet."]],
]);

function whyUnread({ provider, noReading = "" }: AccountBudget) {
  if (provider === "openscale" && noReading === "no-limit-published")
    return [
      "No limit to show",
      "A flat plan: it has no usage limit. It only limits how many agents run at once.",
    ] as const;
  return (
    unread.get(noReading) ??
    (["Not reported", "The host did not say why there is no figure."] as const)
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

function resetTime(atMs: number | null, now: number) {
  if (atMs === null || atMs > MAX_DATE_MS)
    return h("span", "muted", "Reset unknown");
  const due = atMs <= now;
  const label = due ? "Reset due" : timeUntil(atMs, now);
  const time = h("time", "budget-reset", label);
  time.dateTime = utcText(atMs);
  time.title = dateTime.format(atMs);
  time.setAttribute("aria-label", due ? label : `Resets ${label}`);
  return time;
}

function used(window: AccountBudgetWindow | undefined): number {
  return window?.usedPercent ?? -1;
}

function fullest({ windows }: AccountBudget) {
  return windows.toSorted((a, b) => used(b) - used(a))[0];
}

const isLimited = ({ limitUntilMs }: AccountBudget, now: number) =>
  limitUntilMs !== null && limitUntilMs > now;

/** What the account has left. At its limit, only a share within the reserve
 * explains it, and an old figure is told as past. */
function remaining(account: AccountBudget, now: number, stale: boolean) {
  const window = fullest(account);
  const free = window?.usedPercent == null ? null : 100 - window.usedPercent;
  if (
    isLimited(account, now) &&
    (free === null || stale || free > (window?.reservePercent ?? 0))
  )
    return h("span", "budget-usage budget-limit", "Limit reached");
  if (free === null || window?.usedPercent == null)
    return h("span", "muted budget-usage", whyUnread(account)[0]);
  const left = `${Math.round(free)}% left`;
  if (stale) return h("span", "muted budget-usage", `Was ${left}`);
  const gauge = h("meter");
  gauge.min = 0;
  gauge.max = 100;
  gauge.value = window.usedPercent;
  gauge.setAttribute("aria-label", "Share used");
  return h("span", "budget-usage", gauge, h("span", "", left));
}

function windowDetail(window: AccountBudgetWindow, now: number) {
  const percent = window.usedPercent;
  return h(
    "li",
    "budget-window",
    h(
      "strong",
      "",
      window.name === "weekly" ? "Weekly window" : "Short window",
    ),
    h(
      "span",
      "",
      percent === null ? "Not reported" : `${Math.round(percent)}% used`,
    ),
    window.reservePercent !== null &&
      h("span", "", `${window.reservePercent}% reserved`),
    resetTime(window.resetsAtMs, now),
  );
}

function budgetRow(
  account: AccountBudget,
  now: number,
  key: string,
  open: boolean,
) {
  const window = fullest(account);
  const reset = account.limitUntilMs ?? window?.resetsAtMs ?? null;
  const hasFigure = window?.usedPercent != null;
  const stale = account.readAtMs !== null && now - account.readAtMs >= STALE_MS;
  const detail = h("details", "account-budget");
  detail.dataset.account = key;
  detail.open = open;
  const summary = h(
    "summary",
    "",
    h("span", "budget-name", account.name),
    remaining(account, now, stale),
    h(
      "span",
      "budget-timing",
      (hasFigure || reset !== null) && resetTime(reset, now),
      hasFigure &&
        account.readAtMs !== null &&
        h("small", "", `${age(account.readAtMs, now)} old`),
    ),
  );
  summary.dataset.focus = key;
  detail.append(
    summary,
    h(
      "p",
      "muted",
      providers[account.provider],
      account.shared ? " · Shared account" : "",
    ),
    h(
      "p",
      "",
      hasFigure
        ? account.readAtMs !== null && `Read ${age(account.readAtMs, now)} ago.`
        : whyUnread(account)[1],
    ),
    account.limitUntilMs === null || account.limitUntilMs > MAX_DATE_MS
      ? h("span")
      : h(
          "p",
          "",
          "Limit reached until ",
          h("time", "", dateTime.format(account.limitUntilMs)),
        ),
    h(
      "ul",
      "budget-windows",
      ...account.windows.map((entry) => windowDetail(entry, now)),
    ),
  );
  return detail;
}

export function paintAccountBudgets(
  node: HTMLElement,
  health: ViewerHealthSummary | undefined,
  showAccounts: boolean,
  now: number,
) {
  const until = health?.capacityWaitUntilMs ?? 0;
  const accounts = showAccounts ? health?.accounts : undefined;
  const waiting =
    until > now
      ? h(
          "p",
          "notice",
          `Work waits for capacity. Earliest reset ${timeUntil(until, now)}.`,
        )
      : undefined;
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
