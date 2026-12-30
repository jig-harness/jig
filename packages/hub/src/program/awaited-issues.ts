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
import type { KeyMark, KeyPlace } from "../storage/source-items.ts";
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
const FULL_PASS: KeyPlace = { eventId: "", revision: 0 };
const ORDER: readonly AwaitedResult[] = ["unanswered", "elsewhere", "absent"];
const hasRepo = (t: TrackerIssueSource, repo: string) =>
  t.teams.filter((m) =>
    teamRepositories(m).some((r) => r.repositoryId === repo),
  );

const slotOf = (organizationId: string, id: string) =>
  `${organizationId}\0${id}`;
const lastPart = (slot: string) => slot.slice(slot.lastIndexOf("\0") + 1);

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
  };
  const asked = new Map<string, Asked>();
  const retryKey = new Map<string, number>();
  const recalled = new Map<string, KeyMark>();
  /** The issues that ever had a key that a merge waits for, by its project and
   * the key. Only those keys are kept, since a site can have very many. */
  const holders = new Map<string, Set<string>>();
  /** The record that each waiting merge has in the store. */
  const recorded = new Map<string, string>();
  const trackerKeys = (s: IssueSource, repo: string) =>
    trackerKeysFor(s, repo, teamKeys);

  const knowsJiraPrefix = (n: Ns, prefix: string) =>
    n.key !== undefined &&
    (n.key === prefix ||
      Boolean(teamKeys.get(n.slot)?.prefixes.includes(prefix)));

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

  /** Go through the keys that a site's reads gave from `start`. Between
   * two steps the Hub does its other work. Says whether it saw them all. */
  async function eachKeyRead(
    partition: string,
    start: KeyPlace,
    signal: AbortSignal,
    see: (namespace: string, itemId: string, key: string) => void,
  ) {
    let after: KeyPlace | undefined = start;
    let mark: KeyMark | undefined;
    while (after && !signal.aborted) {
      const step = storage.issueKeysRead(partition, after);
      if (step.reset) return { ok: false, reset: true as const };
      for (const { item, key } of step.keys) {
        const of = parseTarget({ partition, target: item });
        if (of?.kind === "issue" && of.namespace !== null)
          see(of.namespace, of.itemId, key);
      }
      mark = step.mark ?? mark;
      after = step.next;
      if (after) await setImmediate();
    }
    return { ok: !after, mark };
  }

  /** Learn what the keys of each project ever began with, and who else had a
   * key that a merge waits for. The whole history is read once, and later only
   * what came since. Says whether it saw all of that. */
  async function recall({ jira }: IssueSource, signal: AbortSignal) {
    if (!jira) return true;
    const partition = trackerPartition(jira.organizationId);
    const scan = (start: KeyPlace) =>
      eachKeyRead(partition, start, signal, (ns, itemId, key) => {
        const slot = slotOf(jira.organizationId, ns);
        holders.get(slotOf(slot, key))?.add(itemId);
        const { prefix } = keyParts(key);
        if (!teamKeys.get(slot)?.prefixes.includes(prefix))
          remember(slot, prefix);
      });
    const saved = recalled.get(partition);
    const inc = saved && (await scan({ after: saved }));
    if (inc?.ok) {
      if (inc.mark) recalled.set(partition, inc.mark);
      return true;
    }
    if (inc && !inc.reset) return false;
    recalled.delete(partition);
    const full = await scan(FULL_PASS);
    if (!full.ok || !full.mark) return full.ok;
    const caught = await scan({ after: full.mark });
    if (caught.ok) recalled.set(partition, caught.mark ?? full.mark);
    return caught.ok;
  }

  /** Look for these keys in the whole history, all in one pass. `recall` adds
   * what comes later. */
  async function findHolders(
    s: IssueSource,
    repo: string,
    keys: Iterable<string>,
    signal: AbortSignal,
  ) {
    const found = new Map<string, Set<string>>();
    const sites = new Map<string, string>();
    for (const key of keys)
      for (const n of nsOf(s, repo)) {
        const name = slotOf(n.slot, key);
        if (!knowsJiraPrefix(n, keyParts(key).prefix) || holders.has(name))
          continue;
        found.set(name, new Set());
        sites.set(n.p, n.t.organizationId);
      }
    for (const [p, site] of sites) {
      const full = await eachKeyRead(p, FULL_PASS, signal, (ns, itemId, key) =>
        found.get(slotOf(slotOf(site, ns), key))?.add(itemId),
      );
      if (!full.ok) return false;
    }
    for (const [name, ids] of found) holders.set(name, ids);
    return true;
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
    repo: string,
    served: readonly Ns[],
    key: string,
    signal: AbortSignal,
  ): Promise<AwaitedResult | SourceItemRef> {
    const { prefix, number } = keyParts(key);
    const f = await n.t.issueNumbered?.(n.id, Number(number), signal, prefix);
    if (!f) return "unanswered";
    remember(n.slot, f.teamKey);
    const isWhole =
      (await findHolders(s, repo, [key], signal)) && (await recall(s, signal));
    if (!isWhole) return "unanswered";
    const had = holders.get(slotOf(n.slot, key)) ?? [];
    const [itemId, ...others] = new Set([
      ...(f.itemId ? [f.itemId] : []),
      ...had,
    ]);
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

  async function readIssue(
    s: IssueSource,
    repo: string,
    key: string,
    { number: pull, mergedAtMs }: MergesToSettle["awaiting"][number],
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
      const out = await readJira(n, s, repo, served, key, signal);
      if (typeof out === "string") res.push(out);
      else ok.push([n.slot, out]);
    }
    if (!res.includes("unconfirmed"))
      for (const [slot, ref] of ok) rememberAlias(slot, `${pull}\0${key}`, ref);
    return askedJira ? summarizeJira(res, ok.length) : undefined;
  }

  async function askMissing(
    s: IssueSource,
    repo: string,
    prefix: string,
    awaiting: MergesToSettle["awaiting"],
    signal: AbortSignal,
  ) {
    const last = (number: number, key: string) =>
      asked.get(`${prefix}${number}\0${key}`) ?? {
        times: 0,
        againAtMs: 0,
        told: false,
      };
    const due = awaiting.flatMap((m) =>
      m.keys.filter((key) => last(m.number, key).againAtMs <= nowMs()),
    );
    if (due.length) await findHolders(s, repo, due, signal);
    let hasAsked = false;
    for (const m of awaiting)
      for (const key of m.keys) {
        if (signal.aborted) return hasAsked;
        const prev = last(m.number, key);
        if (prev.againAtMs > nowMs()) continue;
        const result = await readIssue(s, repo, key, m, signal);
        asked.set(`${prefix}${m.number}\0${key}`, {
          times: prev.times + 1,
          againAtMs: nowMs() + Math.min(LONGEST_MS, FIRST_MS * 2 ** prev.times),
          told: prev.told,
          result,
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
    const wanted = new Set([...asked.keys()].map(lastPart));
    for (const name of holders.keys())
      if (!wanted.has(lastPart(name))) holders.delete(name);
    const waiting = new Set(awaiting.map((m) => `${prefix}${m.number}`));
    for (const workId of recorded.keys())
      if (workId.startsWith(prefix) && !waiting.has(workId))
        recorded.delete(workId);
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

  /** The one key that the record of a merge tells of: the first that Jira
   * answered for. A key of Linear in front has no result and must not hide it. */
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
    const noting = new Map<string, string>();
    for (const { number, keys } of awaiting) {
      const workId = `${prefix}${number}`;
      const [first = ""] = keys;
      const lead = asked.get(`${workId}\0${first}`);
      if (lead) tellWaiting(workId, first, lead);
      const { key, entry } = answeredByJira(workId, keys) ?? {};
      if (!key || !entry?.result) continue;
      const { result, againAtMs } = entry;
      const record = { key, result, againAtMs };
      const said = JSON.stringify(record);
      if (recorded.get(workId) === said) continue;
      updates.push({ number, record });
      noting.set(workId, said);
    }
    if (!hasJira) return;
    const keep = new Set(awaiting.map((m) => m.number));
    if (await storage.syncAwaitedIssues(s.forgeId, repo, keep, updates))
      for (const [workId, said] of noting) recorded.set(workId, said);
  }

  async function settle(
    s: IssueSource,
    repo: string,
    look: () => MergesToSettle,
    signal: AbortSignal,
  ) {
    const prefix = `pull:${s.forgeId}:${repo}:`;
    const hasJira = Boolean(trackerKeys(s, repo).jiraSites?.length);
    if ((hasJira && !(await recall(s, signal))) || signal.aborted)
      return { awaiting: [], toAdopt: [] };
    // Before a merge goes on with one issue, any other text in it that looks like
    // a key is held against the present keys of all projects.
    const lookAgain = async () => {
      const seen = look();
      const isNews =
        hasJira && seen.otherKey && (await learnProjectKeys(s, repo, signal));
      return isNews ? look() : seen;
    };
    let found = await lookAgain();
    const hasAsked = await askMissing(s, repo, prefix, found.awaiting, signal);
    if (signal.aborted) return found;
    if (hasAsked) found = await lookAgain();
    await syncWaiting(s, repo, prefix, hasJira, found.awaiting);
    return found;
  }

  return { settle, trackerKeys };
}
