import type {
  AccountBudget,
  AccountBudgetWindow,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import {
  budgetBalance,
  budgetCalendar,
  budgetLegend,
  budgetRunway,
  calendarTicks,
} from "./account-budget-charts.ts";
import {
  type AccountPace,
  accountPace,
  type BudgetGap,
  budgetGaps,
  currentReading,
  leadingWindow,
  WEEK_MS,
  windowDuration,
} from "./account-pace.ts";
import { h, paint } from "./dom.ts";
import { age } from "./health-model.ts";
import {
  accountName,
  type AccountProviders,
  accountProviders,
  providerMark,
  providerName,
} from "./provider-mark.ts";
import { utcText } from "./wall-time.ts";

const MAX_DATE_MS = 8_640_000_000_000_000;
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "always" });
const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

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

const calendarDate = new Intl.DateTimeFormat(undefined, {
  dateStyle: "short",
  timeZone: "UTC",
});
const dayWord = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  timeZone: "UTC",
});
const clockTime = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});

function moment(at: number, now: number): string {
  if (at - now > WEEK_MS) return dateTime.format(at);
  const day =
    calendarDate.format(at) === calendarDate.format(now)
      ? "today"
      : dayWord.format(at);
  return `${day} ${clockTime.format(at)}`;
}

function resetTime(atMs: number | null, now: number, verb = "Resets") {
  if (atMs === null || atMs > MAX_DATE_MS)
    return h("span", "muted", "Reset unknown");
  const label = atMs <= now ? "Reset passed" : `${verb} ${moment(atMs, now)}`;
  const full =
    atMs <= now
      ? `Reset was due ${dateTime.format(atMs)} UTC`
      : `${verb} ${dateTime.format(atMs)} UTC`;
  const time = h("time", "budget-reset", label);
  time.dateTime = utcText(atMs);
  time.title = full;
  time.setAttribute("aria-label", full);
  return time;
}

const groups = {
  gemini: "Gemini models",
  "claude-gpt": "Claude and GPT models",
};
type Group = keyof typeof groups | undefined;
type Ticks = ReturnType<typeof calendarTicks>;

const isLimited = ({ limitUntilMs, noReading }: AccountBudget, now: number) =>
  noReading !== "sign-in-ended" &&
  limitUntilMs !== null &&
  limitUntilMs > now &&
  limitUntilMs <= MAX_DATE_MS;

function windowLabel(window: AccountBudgetWindow) {
  const length = windowDuration(window);
  if (length === WEEK_MS) return "Weekly limit";
  if (length === 18_000_000) return "Five-hour limit";
  if (length && length % 86_400_000 === 0)
    return `${length / 86_400_000}-day limit`;
  if (window.name === "monthly") return "Monthly limit";
  return window.name === "weekly" ? "Long limit" : "Short limit";
}

function figure(pace: AccountPace, stale: boolean) {
  if (pace.left === null) return "Not reported";
  const old =
    stale || (pace.kind === "unavailable" && pace.reason === "reset-passed");
  return `${old ? "Was " : ""}${Math.round(pace.left)}% left`;
}

function durationBeforeReset(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 24) {
    const days = Math.round((hours / 24) * 10) / 10;
    return `${days} ${days === 1 ? "day" : "days"}`;
  }
  if (hours >= 1) {
    const count = Math.round(hours);
    return `${count} ${count === 1 ? "hour" : "hours"}`;
  }
  const minutes = Math.max(1, Math.round(ms / 60_000));
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

const missingForecast = {
  "new-window": "Too early to forecast",
  duration: "Window length unavailable",
  "reset-passed": "Waiting for a fresh reading",
  "reset-unknown": "Forecast needs a reset time",
  reading: "No current forecast",
};

function crossingWords(
  reaches: number,
  now: number,
  reserve: number,
  onPace: boolean,
) {
  if (reaches <= now)
    return reserve ? "May be at reserve now" : "May be out now";
  const end = reserve ? "Reaches reserve" : "Runs out";
  return `${onPace ? "On pace · " : ""}${end} ${moment(reaches, now)}`;
}

function forecastWords(pace: AccountPace, now: number, compact = false) {
  if (pace.kind === "reached")
    return pace.reserve ? "At reserve now" : "Limit reached";
  if (pace.kind === "unavailable") return missingForecast[pace.reason];
  const { reaches, reset, reserve, spare, onPace } = pace;
  if (reaches !== null && reset !== null) {
    const text = crossingWords(reaches, now, reserve, onPace);
    return compact
      ? text
      : `${text}, ${durationBeforeReset(reset - Math.max(now, reaches))} before reset`;
  }
  if (onPace) return "On pace";
  const left = Math.round(spare);
  if (!reserve) return `About ${left}% left at reset`;
  return `About ${left}% above reserve${compact ? "" : " at reset"}`;
}

function tone(pace: AccountPace | undefined) {
  if (pace?.kind === "reached") return "budget-risk";
  if (pace?.kind !== "forecast") return "muted";
  if (pace.reaches !== null) return "budget-risk";
  return pace.onPace ? "" : "budget-room";
}

function windowDetail(pace: AccountPace, now: number, stale: boolean) {
  const { window, reserve } = pace;
  return h(
    "li",
    "budget-window",
    h(
      "div",
      "budget-window-head",
      h("strong", "", windowLabel(window)),
      h("span", "", figure(pace, stale)),
    ),
    budgetBalance(pace, stale),
    h(
      "div",
      "budget-window-foot",
      h("span", tone(pace), forecastWords(pace, now)),
      resetTime(window.resetsAtMs, now),
    ),
    reserve > 0 &&
      h("div", "muted", `Jig keeps ${reserve}% in reserve for other work.`),
  );
}

function readingAge(account: AccountBudget, now: number, stale: boolean) {
  if (account.readAtMs === null) return undefined;
  if (account.readAtMs > now)
    return h("p", "", "The reading time is ahead of this clock.");
  const elapsed = age(account.readAtMs, now);
  return h(
    "p",
    "",
    stale ? `Usage was last read ${elapsed} ago.` : `Read ${elapsed} ago.`,
  );
}

function runwayFor(
  { lead, heldUntil, gaps }: BudgetRow,
  now: number,
  ticks: Ticks,
) {
  return budgetRunway(ticks, now, {
    reset: heldUntil ?? lead?.reset ?? null,
    gaps,
    forecast: lead?.kind === "forecast",
    newWindow:
      !gaps.length &&
      lead?.kind === "unavailable" &&
      lead.reason === "new-window",
  });
}

function recoveryTime(gap: BudgetGap, now: number) {
  return resetTime(
    gap.ends,
    now,
    gap.observedUntil === gap.ends ? "Back" : "Forecast back",
  );
}

function outlook(
  { account, lead, stale, heldUntil, gaps, windows }: BudgetRow,
  now: number,
) {
  const gap = gaps[0];
  const balance = lead?.left != null ? figure(lead, stale) : "";
  if (heldUntil !== null)
    return h(
      "span",
      "budget-outlook budget-risk",
      h("strong", "", balance ? `${balance} · Limit reached` : "Limit reached"),
      gap ? recoveryTime(gap, now) : resetTime(heldUntil, now, "Back"),
    );
  if (account.noReading === "sign-in-ended" || lead?.left == null)
    return h("span", "budget-outlook muted", whyUnread(account)[0]);
  return h(
    "span",
    "budget-outlook",
    h(
      "strong",
      "",
      balance,
      " · ",
      h("span", tone(lead), forecastWords(lead, now, true)),
    ),
    h(
      "span",
      "budget-facts",
      `${windowLabel(lead.window)} · `,
      gap && gap.ends > (lead.reset ?? Infinity)
        ? recoveryTime(gap, now)
        : resetTime(lead.reset, now),
      windows.some(
        (window) => window !== lead && window.kind === "unavailable",
      ) && h("span", "", " · Other window has no forecast"),
      stale &&
        account.readAtMs !== null &&
        account.readAtMs <= now &&
        ` · ${age(account.readAtMs, now)} old`,
    ),
  );
}

type BudgetRow = {
  account: AccountBudget;
  group: Group;
  key: string;
  windows: AccountPace[];
  highestUsage: number;
  lead: AccountPace | undefined;
  heldUntil: number | null;
  gaps: readonly BudgetGap[];
  stale: boolean;
};

function budgetRow(
  row: BudgetRow,
  now: number,
  ticks: Ticks,
  detail = h("details"),
) {
  const { account, group, key, windows, heldUntil } = row;
  const quiet =
    account.noReading === "no-limit-published" && heldUntil === null;
  detail.className = `account-budget${quiet ? " budget-quiet" : ""}`;
  detail.dataset.account = key;
  const summary = detail.querySelector("summary") ?? h("summary");
  summary.dataset.focus = key;
  const identity = h(
    "span",
    "budget-identity",
    h("span", "budget-name", providerMark(account.provider), account.name),
    group &&
      h(
        "small",
        "",
        groups[group],
        windows.every(({ window }) => window.applies === false) &&
          " · No work configured",
      ),
  );
  paint(summary, [
    identity,
    ...(!quiet ? [runwayFor(row, now, ticks)] : []),
    outlook(row, now),
  ]);
  if (!summary.parentNode) detail.append(summary);

  const explanation = budgetDetails(row, now);
  const prior = detail.querySelector(".budget-details");
  if (!prior) detail.append(explanation);
  else if (prior.outerHTML !== explanation.outerHTML)
    prior.replaceWith(explanation);
  return detail;
}

function budgetDetails(
  { account, windows, lead, stale, heldUntil, gaps }: BudgetRow,
  now: number,
) {
  const gap = gaps[0];
  return h(
    "div",
    "budget-details",
    h(
      "p",
      "muted",
      providerName(account.provider),
      account.shared ? " · Shared account" : "",
    ),
    account.models?.length &&
      h("p", "", `Models: ${account.models.join(", ")}`),
    readingAge(account, now, stale),
    heldUntil !== null &&
      gap &&
      h("p", "", "Limit reached. ", recoveryTime(gap, now)),
    (lead?.left == null || (stale && account.noReading)) &&
      h("p", "", whyUnread(account)[1]),
    windows.some((window) => window.kind === "forecast") &&
      h("p", "muted budget-marker-key", "▲ Time left at an even pace"),
    windows.length > 0 &&
      h(
        "ul",
        "budget-windows",
        ...windows.map((entry) => windowDetail(entry, now, stale)),
      ),
  );
}

function accountRows(
  accounts: readonly AccountBudget[],
  now: number,
): BudgetRow[] {
  const counts = new Map<string, number>();
  return accounts.flatMap((account) => {
    const name = `${account.provider}-${account.name}`;
    const occurrence = (counts.get(name) ?? 0) + 1;
    counts.set(name, occurrence);
    const stale =
      account.noReading === "access-expired" ||
      account.noReading === "sign-in-ended" ||
      (account.readAtMs !== null && !currentReading(account.readAtMs, now));
    const paces = account.windows.map((w) =>
      accountPace(w, account.readAtMs, now, stale),
    );
    const byGroup = Map.groupBy(paces, ({ window }) => window.group);
    if (!byGroup.size) byGroup.set(undefined, []);
    const heldUntil = isLimited(account, now) ? account.limitUntilMs : null;
    return [...byGroup].map(([group, windows]) => {
      const configured = windows.filter(
        ({ window }) => window.applies !== false,
      );
      const chartWindows = configured.length ? configured : windows;
      const referenceOnly = windows.length > 0 && configured.length === 0;
      const groupHold = referenceOnly ? null : heldUntil;
      return {
        account,
        key: `budget-${name}-${occurrence}-${group ?? "all"}`,
        group,
        windows,
        highestUsage: Math.max(
          -1,
          ...configured.map(({ window }) => window.usedPercent ?? -1),
        ),
        lead: leadingWindow(chartWindows, true),
        heldUntil: groupHold,
        gaps: budgetGaps(chartWindows, now, groupHold, referenceOnly),
        stale,
      };
    });
  });
}

function usableNow(pace: AccountPace, now: number): number {
  if (pace.kind === "forecast" && pace.reaches !== null && pace.reaches <= now)
    return 0;
  if (
    pace.kind === "unavailable" &&
    pace.reason !== "duration" &&
    pace.reason !== "new-window"
  )
    return 0;
  return (pace.left ?? 0) - pace.reserve;
}

function countsForJig({ account, windows }: BudgetRow): boolean {
  if (account.noReading === "sign-in-ended") return false;
  return (
    !windows.length || windows.some(({ window }) => window.applies !== false)
  );
}

function roomNow({ account, windows }: BudgetRow, now: number): number {
  const applicable = windows.filter(({ window }) => window.applies !== false);
  if (!applicable.length || isLimited(account, now)) return 0;
  return Math.min(...applicable.map((pace) => usableNow(pace, now)));
}

function earlierReturn(gap: BudgetGap, other: BudgetGap): boolean {
  const held = gap.observedUntil !== null;
  const otherHeld = other.observedUntil !== null;
  return held === otherHeld ? gap.ends < other.ends : held;
}

function returnWords(gap: BudgetGap): string {
  if (gap.observedUntil === null) return "is forecast to regain budget first";
  return gap.observedUntil === gap.ends
    ? "is due back next"
    : "is held and forecast to resume next";
}

function rowName({ account, group }: BudgetRow): HTMLElement {
  const name = group ? `${account.name} · ${groups[group]}` : account.name;
  return accountName(name, account.provider);
}

function accountHighlights(rows: readonly BudgetRow[], now: number) {
  let room: { row?: BudgetRow; left: number } = { left: 0 };
  let next: { row: BudgetRow; gap: BudgetGap } | undefined;
  for (const row of rows.filter(countsForJig)) {
    const [gap] = row.gaps;
    if (gap && (!next || earlierReturn(gap, next.gap))) next = { row, gap };
    const left = roomNow(row, now);
    if (left > room.left) room = { row, left };
  }
  return [
    ...(room.row ? [rowName(room.row), " has the most room now"] : []),
    ...(room.row && next ? [", and "] : []),
    ...(next
      ? [
          rowName(next.row),
          ` ${returnWords(next.gap)} (${moment(next.gap.ends, now)})`,
        ]
      : []),
  ];
}

function repoPhrase(repositories: readonly string[]): string {
  if (repositories.length === 1) return ` in ${repositories[0]}`;
  if (repositories.length === 2)
    return ` in ${repositories[0]} and ${repositories[1]}`;
  return repositories.length > 2
    ? ` in ${repositories.length} repositories`
    : "";
}

function accountPhrase(
  accounts: readonly string[] | undefined,
  providers: AccountProviders,
): (HTMLElement | string)[] {
  const [first, second] = (accounts ?? []).map((name) =>
    accountName(name, providers.get(name)),
  );
  if (!accounts || !first) return ["account limits"];
  if (!second) return [first];
  if (accounts.length === 2) return [first, " and ", second];
  return [first, ` and ${accounts.length - 1} other accounts`];
}

function waitBanner(
  health: ViewerHealthSummary | undefined,
  providers: AccountProviders,
  now: number,
): (HTMLElement | string)[] | undefined {
  const until = health?.capacityWaitUntilMs ?? 0;
  if (until <= now) return undefined;
  const when = timeUntil(until, now);
  const detail = health?.capacityWait;
  if (!detail) return [`Work waits for capacity. Earliest reset ${when}.`];
  const { items, repositories, accounts } = detail;
  const count = `${items} ${items === 1 ? "item" : "items"}`;
  const verb = items === 1 ? "waits" : "wait";
  const timing = accounts?.length === 1 ? when : `earliest ${when}`;
  return [
    `${count}${repoPhrase(repositories)} ${verb} for `,
    ...accountPhrase(accounts, providers),
    ` to reset (${timing}).`,
  ];
}

function budgetHeading(
  budgets: readonly BudgetRow[],
  ticks: Ticks,
  now: number,
  waiting?: HTMLElement,
) {
  const title = [h("h2", "", "Accounts"), ...(waiting ? [waiting] : [])];
  if (
    !budgets.some(
      ({ account, windows }) => windows.length > 0 || isLimited(account, now),
    )
  )
    return title;
  const highlights = accountHighlights(budgets, now);
  return [
    ...title,
    h(
      "p",
      "budget-highlights",
      ...(highlights.length
        ? [...highlights, "."]
        : ["Waiting for current budget readings."]),
    ),
    h(
      "p",
      "budget-caption",
      "Next 7 days at the average pace of each window · UTC",
    ),
    budgetLegend(),
    budgetCalendar(ticks, now),
  ];
}

export function paintAccountBudgets(
  node: HTMLElement,
  health: ViewerHealthSummary | undefined,
  showAccounts: boolean,
  now: number,
) {
  const accounts = showAccounts ? health?.accounts : undefined;
  const banner = waitBanner(health, accountProviders(accounts), now);
  const waiting = banner && h("p", "notice", ...banner);
  if (!accounts?.length) {
    paint(node, waiting ? [waiting] : []);
    node.hidden = !waiting;
    return;
  }
  node.hidden = false;
  const heading =
    node.querySelector<HTMLElement>(".budget-heading") ??
    h("header", "budget-heading");
  const list =
    node.querySelector<HTMLElement>(".budget-rows") ?? h("div", "budget-rows");
  if (!list.parentNode) node.replaceChildren(heading, list);
  const prior = new Map(
    [...list.querySelectorAll<HTMLDetailsElement>("details[data-account]")].map(
      (row) => [row.dataset.account, row],
    ),
  );
  const budgets = accountRows(accounts, now);
  const retained = budgets.filter(({ key }) => prior.has(key));
  const arriving = budgets
    .filter(({ key }) => !prior.has(key))
    .sort(
      (a, b) =>
        Number(isLimited(b.account, now)) - Number(isLimited(a.account, now)) ||
        Number(a.account.noReading === "no-limit-published") -
          Number(b.account.noReading === "no-limit-published") ||
        b.highestUsage - a.highestUsage ||
        Number(b.windows.length > 0) - Number(a.windows.length > 0) ||
        a.account.name.localeCompare(b.account.name),
    );
  const ticks = calendarTicks(now);
  paint(heading, budgetHeading(budgets, ticks, now, waiting));
  // Keep the position and focus of existing rows as their forecasts change.
  // Sort newly shown rows without moving the disclosures already on screen.
  for (const budget of [...retained, ...arriving]) {
    const row = budgetRow(budget, now, ticks, prior.get(budget.key));
    if (!row.parentNode) list.append(row);
    prior.delete(budget.key);
  }
  for (const row of prior.values()) row.remove();
}
