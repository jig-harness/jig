// Scope: merges of listed authors waiting for an unread tracker issue.
import { setImmediate } from "node:timers/promises";
import { issueTarget, parseTarget } from "../intake/index.ts";
import {
  type AwaitedResult,
  type AwaitedUpdate,
  keyParts,
  type TrackerKeys,
} from "../storage/awaited-issue.ts";
import {
  type RecoveredHubStorage,
  type SourceItemRef,
  trackerPartition,
} from "../storage/index.ts";
import type { KeyPlace } from "../storage/source-items.ts";
import type { MergesToSettle } from "../storage/take-over-pull.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  type IssueSource,
  teamRepositories,
  type TrackerIssueSource,
  trackerSources,
} from "./issue-offers.ts";

const FIRST_MS = 600_000;
const LONGEST_MS = 86_400_000;
/** A read is stored a while after its own time, so each look at the new ones
 * begins this long before the last look. */
const STORED_LATE_MS = 120_000;
const ORDER: readonly AwaitedResult[] = ["unanswered", "elsewhere", "absent"];
const hasRepo = (t: TrackerIssueSource, repo: string) =>
  t.teams.filter((m) =>
    teamRepositories(m).some((r) => r.repositoryId === repo),
  );

const slotOf = (organizationId: string, id: string) =>
  `${organizationId}\0${id}`;

const nsOf = (s: IssueSource, repo: string) =>
  trackerSources(s).flatMap((t) =>
    t.issueNumbered
      ? hasRepo(t, repo).map(({ teamId, key }) => ({
          t,
          id: teamId,
          p: trackerPartition(t.organizationId),
          key: key?.toUpperCase(),
          slot: slotOf(t.organizationId, teamId),
        }))
      : [],
  );
type Ns = ReturnType<typeof nsOf>[number];

function collectAliases(
  jira: readonly Ns[],
  byTeam: ReadonlyMap<string, TrackerKeys>,
) {
  const aliases: Record<string, SourceItemRef[]> = {};
  for (const n of jira)
    for (const [k, refs] of Object.entries(byTeam.get(n.slot)?.aliases ?? {}))
      aliases[k] = [...(aliases[k] ?? []), ...refs];
  return aliases;
}

export function trackerKeysFor(
  s: IssueSource | undefined,
  repo: string,
  byTeam: ReadonlyMap<string, TrackerKeys>,
): TrackerKeys {
  if (!s) return { prefixes: [], saidAtMs: Infinity };
  const all = nsOf(s, repo);
  const jira = all.filter((n) => n.key !== undefined);
  const prefixes = [
    ...new Set(
      all.flatMap((n) => [
        ...(n.key ? [n.key] : []),
        ...(byTeam.get(n.slot)?.prefixes ?? []),
      ]),
    ),
  ];
  const saidAtMs = Math.min(
    ...all
      .filter((n) => !n.key)
      .map((n) => byTeam.get(n.slot)?.saidAtMs ?? -Infinity),
  );
  const jiraSites =
    s.jira && hasRepo(s.jira, repo).length
      ? [trackerPartition(s.jira.organizationId)]
      : [];
  const aliases = collectAliases(jira, byTeam);
  return {
    prefixes,
    saidAtMs,
    jiraSites,
    ...(Object.keys(aliases).length ? { aliases } : {}),
  };
}

function summarizeJira(
  res: readonly AwaitedResult[],
  provenCount: number,
): AwaitedResult | undefined {
  if (res.includes("unconfirmed")) return "unconfirmed";
  if (provenCount > 0) return undefined;
  return ORDER.find((r) => res.includes(r)) ?? "absent";
}

export function createAwaitedIssues(
  storage: Pick<RecoveredHubStorage, "issueKeysRead" | "syncAwaitedIssues">,
  nowMs: () => number,
  onWaiting: (workId: string, refused: RefusedCommand) => void,
  teamKeys: Map<string, TrackerKeys>,
) {
  type Asked = {
    times: number;
    againAtMs: number;
    told: boolean;
    result?: AwaitedResult | undefined;
    noted: boolean;
  };
  const asked = new Map<string, Asked>();
  const retryKey = new Map<string, number>();
  const recalledAtMs = new Map<string, number>();
  const trackerKeys = (s: IssueSource, repo: string) =>
    trackerKeysFor(s, repo, teamKeys);

  function remember(slot: string, key: string, saidAtMs = 0) {
    const prev = teamKeys.get(slot);
    const prefixes = [...new Set([...(prev?.prefixes ?? []), key])];
    teamKeys.set(slot, { ...prev, prefixes, saidAtMs });
    return prefixes;
  }

  function rememberAlias(slot: string, key: string, issue: SourceItemRef) {
    const prev = teamKeys.get(slot) ?? { prefixes: [], saidAtMs: 0 };
    const known = prev.aliases?.[key] ?? [];
    teamKeys.set(slot, {
      ...prev,
      aliases: { ...prev.aliases, [key]: [...known, issue] },
    });
  }

  /** Go through the keys that the reads of a site gave since a time. Between
   * two steps the Hub does its other work. Says whether it saw them all. */
  async function eachKeyRead(
    partition: string,
    fromMs: number,
    signal: AbortSignal,
    see: (namespace: string, itemId: string, key: string) => void,
  ) {
    let after: KeyPlace | undefined = {
      atMs: fromMs,
      eventId: "",
      revision: 0,
    };
    while (after && !signal.aborted) {
      const step = storage.issueKeysRead(partition, after);
      for (const { item, key } of step.keys) {
        const of = parseTarget({ partition, target: item });
        if (of?.kind === "issue" && of.namespace !== null)
          see(of.namespace, of.itemId, key);
      }
      after = step.next;
      if (after) await setImmediate();
    }
    return !after;
  }

  /** Learn what the keys of each project ever began with. The whole history is
   * read once, and later only what came since. */
  async function recallPrefixes({ jira }: IssueSource, signal: AbortSignal) {
    if (!jira) return;
    const partition = trackerPartition(jira.organizationId);
    const atMs = nowMs();
    const last = recalledAtMs.get(partition) ?? 0;
    // A clock that was set back gives new reads an earlier time.
    const fromMs = atMs < last ? 0 : Math.max(0, last - STORED_LATE_MS);
    const isWhole = await eachKeyRead(
      partition,
      fromMs,
      signal,
      (ns, _, key) => {
        const slot = slotOf(jira.organizationId, ns);
        const { prefix } = keyParts(key);
        if (!teamKeys.get(slot)?.prefixes.includes(prefix))
          remember(slot, prefix);
      },
    );
    if (isWhole) recalledAtMs.set(partition, atMs);
  }

  /** Ask each project for its present key. They are asked side by side, since
   * an ordinary merge waits for the answers. */
  async function learnProjectKeys(
    s: IssueSource,
    repo: string,
    signal: AbortSignal,
  ) {
    const keys = await Promise.all(
      nsOf(s, repo).map(async (n) => {
        if (!n.key || (retryKey.get(n.slot) ?? 0) > nowMs()) return undefined;
        retryKey.set(n.slot, nowMs() + FIRST_MS);
        const key = await n.t.projectKey?.(n.id, signal);
        if (key) remember(n.slot, key);
        return key;
      }),
    );
    return keys.some(Boolean);
  }

  async function readLinear(
    n: Ns,
    s: IssueSource,
    prefix: string,
    num: number,
    mergedAtMs: number | null,
    signal: AbortSignal,
  ) {
    const said = teamKeys.get(n.slot);
    if (
      said &&
      !said.prefixes.includes(prefix) &&
      (mergedAtMs ?? 0) <= said.saidAtMs
    )
      return;
    // A merge that lands while Linear answers can name a newer key.
    const askedAtMs = nowMs();
    const f = await n.t.issueNumbered?.(n.id, num, signal);
    if (
      f &&
      remember(n.slot, f.teamKey, askedAtMs).includes(prefix) &&
      f.itemId
    )
      await s.refresher.refresh(
        { partition: n.p, target: issueTarget(n.id, f.itemId) },
        signal,
      );
  }

  async function readJira(
    n: Ns,
    s: IssueSource,
    served: readonly Ns[],
    key: string,
    signal: AbortSignal,
  ): Promise<AwaitedResult | SourceItemRef> {
    const { prefix, number } = keyParts(key);
    const f = await n.t.issueNumbered?.(n.id, Number(number), signal, prefix);
    if (!f) return "unanswered";
    remember(n.slot, f.teamKey);
    const ids = new Set(f.itemId ? [f.itemId] : []);
    const isWhole = await eachKeyRead(n.p, 0, signal, (ns, itemId, seen) => {
      if (ns === n.id && seen === key) ids.add(itemId);
    });
    if (!isWhole) return "unanswered";
    const [itemId, ...others] = ids;
    if (others.length) return "unconfirmed";
    if (!itemId) return "absent";
    // An issue that moved links only from a project that serves the repository.
    const home = f.elsewhere
      ? served.find((m) => m.p === n.p && m.id === f.elsewhere)
      : n;
    if (!home) return "elsewhere";
    const target = issueTarget(home.id, itemId);
    const r = await s.refresher.refresh({ partition: n.p, target }, signal);
    if (r.kind === "refreshed") return { partition: n.p, item: target };
    const isGone = r.kind === "unread" && r.reason === "not-visible";
    return isGone && !f.itemId ? "unconfirmed" : "unanswered";
  }

  const knowsJiraPrefix = (n: Ns, prefix: string) =>
    n.key === prefix ||
    Boolean(teamKeys.get(n.slot)?.prefixes.includes(prefix));

  async function readIssue(
    s: IssueSource,
    repo: string,
    key: string,
    mergedAtMs: number | null,
    signal: AbortSignal,
  ): Promise<AwaitedResult | undefined> {
    const { prefix, number } = keyParts(key);
    const res: AwaitedResult[] = [];
    const ok: [string, SourceItemRef][] = [];
    let askedJira = false;
    const served = nsOf(s, repo);
    for (const n of served) {
      if (!n.key) {
        await readLinear(n, s, prefix, Number(number), mergedAtMs, signal);
        continue;
      }
      if (!knowsJiraPrefix(n, prefix)) continue;
      askedJira = true;
      const out = await readJira(n, s, served, key, signal);
      if (typeof out === "string") res.push(out);
      else ok.push([n.slot, out]);
    }
    if (!res.includes("unconfirmed"))
      for (const [slot, ref] of ok) rememberAlias(slot, key, ref);
    return askedJira ? summarizeJira(res, ok.length) : undefined;
  }

  async function askMissing(
    s: IssueSource,
    repo: string,
    prefix: string,
    awaiting: MergesToSettle["awaiting"],
    signal: AbortSignal,
  ) {
    let hasAsked = false;
    for (const m of awaiting)
      for (const key of m.keys) {
        if (signal.aborted) return hasAsked;
        const slot = `${prefix}${m.number}\0${key}`;
        const prev = asked.get(slot) ?? {
          times: 0,
          againAtMs: 0,
          told: false,
          noted: false,
        };
        if (prev.againAtMs > nowMs()) continue;
        const result = await readIssue(s, repo, key, m.mergedAtMs, signal);
        asked.set(slot, {
          times: prev.times + 1,
          againAtMs: nowMs() + Math.min(LONGEST_MS, FIRST_MS * 2 ** prev.times),
          told: prev.told,
          result,
          noted: false,
        });
        hasAsked = true;
      }
    return hasAsked;
  }

  function pruneAsked(prefix: string, awaiting: MergesToSettle["awaiting"]) {
    const active = new Set(
      awaiting.flatMap((m) => m.keys.map((k) => `${prefix}${m.number}\0${k}`)),
    );
    for (const slot of asked.keys())
      if (slot.startsWith(prefix) && !active.has(slot)) asked.delete(slot);
  }

  function tellWaiting(workId: string, key: string, entry: Asked) {
    if (entry.told) return;
    entry.told = true;
    onWaiting(
      workId,
      new RefusedCommand(
        "issue-unread",
        `it names ${key}, which the Hub has not read as an issue of the repository`,
      ),
    );
  }

  /** A key of Linear in front has no result and must not hide Jira's. */
  const answeredByJira = (workId: string, keys: readonly string[]) =>
    keys
      .map((key) => ({ key, entry: asked.get(`${workId}\0${key}`) }))
      .find(({ entry }) => entry?.result);

  async function syncWaiting(
    s: IssueSource,
    repo: string,
    prefix: string,
    hasJira: boolean,
    awaiting: MergesToSettle["awaiting"],
  ) {
    pruneAsked(prefix, awaiting);
    const updates: AwaitedUpdate[] = [];
    const noting: Asked[] = [];
    for (const { number, keys } of awaiting) {
      const workId = `${prefix}${number}`;
      const [first = ""] = keys;
      const lead = asked.get(`${workId}\0${first}`);
      if (lead) tellWaiting(workId, first, lead);
      const { key, entry } = answeredByJira(workId, keys) ?? {};
      if (!key || !entry?.result || entry.noted) continue;
      const { result, againAtMs } = entry;
      updates.push({ number, record: { key, result, againAtMs } });
      noting.push(entry);
    }
    if (!hasJira) return;
    const keep = new Set(awaiting.map((m) => m.number));
    if (await storage.syncAwaitedIssues(s.forgeId, repo, keep, updates))
      for (const e of noting) e.noted = true;
  }

  async function settle(
    s: IssueSource,
    repo: string,
    look: () => MergesToSettle,
    signal: AbortSignal,
  ) {
    const prefix = `pull:${s.forgeId}:${repo}:`;
    const hasJira = Boolean(trackerKeys(s, repo).jiraSites?.length);
    if (hasJira) await recallPrefixes(s, signal);
    if (signal.aborted) return { awaiting: [], toAdopt: [] };
    let found = look();
    if (hasJira && found.otherKey && (await learnProjectKeys(s, repo, signal)))
      found = look();
    const hasAsked = await askMissing(s, repo, prefix, found.awaiting, signal);
    if (signal.aborted) return found;
    if (hasAsked) found = look();
    await syncWaiting(s, repo, prefix, hasJira, found.awaiting);
    return found;
  }

  return { settle, trackerKeys };
}
