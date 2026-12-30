// Scope: one dispatcher that takes one Jira issue, for tests: the real claim,
// client, ledger and journal against the writable stand-in, with a Hub that
// answers from memory and a clock that only the test moves.
import { strict as assert } from "node:assert";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EffectHub } from "../../packages/dispatcher/src/effects/hub.ts";
import { openEffectJournal } from "../../packages/dispatcher/src/effects/journal.ts";
import {
  effectLedger,
  type EffectLedger,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import type { Grant } from "../../packages/dispatcher/src/host/hub.ts";
import {
  claimJiraIssue,
  type JiraClaimRecord,
} from "../../packages/dispatcher/src/host/jira-claim.ts";
import {
  tellUntold,
  undoJiraClaim,
} from "../../packages/dispatcher/src/host/jira-claim-undo.ts";
import type { JiraClaimHub } from "../../packages/dispatcher/src/publisher/jira-claim-hub.ts";
import {
  parseSettings,
  type PublisherSettings,
} from "../../packages/dispatcher/src/publisher/settings.ts";
import { HubRefusal } from "../../packages/protocol/src/enrollment-failure.ts";
import type { JiraEvidence } from "../../packages/protocol/src/jira-claim.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import * as F from "./hub-jira-fixture.ts";
import { DEFAULT_ACTOR } from "./hub-jira-rules.ts";

export const T0 = 1_766_000_000_000;
export const ISSUE = "20001";
export const REPO = "sample/widgets";
export const US = DEFAULT_ACTOR;
export const HUB_ID = "hub-1";
export const LEASE_MS = 600_000;
export const leaseOf = (digit: number) => String(digit).repeat(32);
const actor = (accountId: string, accountType: "atlassian" | "app") => ({
  ...{ accountId, accountType, displayName: accountId, active: true },
});
export const PERSON = actor("person-2", "atlassian");
export const RULE = actor("rule-1", "app");

type StandIn = ReturnType<typeof F.startStandInJira>;
type Request = StandIn["requests"][number];
export type Step = (request: Request, count: number) => unknown;

const sites = new Map<string, StandIn>();
/** A `fetch` that asks an open site in this process and sends the rest on. Each
 * write to Jira has a connection of its own, so a thousand claims over the
 * network would use up the machine's ports. */
export const fetchWithoutConnections = (send: typeof fetch) =>
  async function direct(...[input, init]: Parameters<typeof fetch>) {
    const site = sites.get(new URL(String(input)).origin);
    if (!site || input instanceof Request) return await send(input, init);
    const request = new Request(String(input), init);
    const { signal } = request;
    signal.throwIfAborted();
    const stopped = Promise.withResolvers<never>();
    const stop = () => stopped.reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([site.answer(request), stopped.promise]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };

/** A site with one open issue. `at` runs before each request is answered, and
 * the clock moves by 10 ms with each. */
export function openSite(fields: Parameters<typeof F.jiraIssue>[2] = {}) {
  const jira = F.startStandInJira({ writable: true });
  const { origin } = new URL(jira.url);
  sites.set(origin, jira);
  let nowMs = T0;
  let count = 0;
  jira.state.nowMs = () => nowMs;
  jira.put(F.jiraIssue(1, T0, fields));
  const steps: Step[] = [];
  jira.state.override = async (request) => {
    nowMs += 10;
    count += 1;
    for (const step of steps) {
      const answer = await step(request, count);
      if (answer instanceof Response) return answer;
    }
    return undefined;
  };
  return {
    jira,
    now: () => nowMs,
    advance: (ms: number) => {
      nowMs += ms;
    },
    at: (step: Step) => void steps.push(step),
    /** What was asked, as `GET changelog`; a write is in capitals already. */
    asked: () => jira.requests.map(nameOf),
    writes: () =>
      jira.requests.filter(({ method }) => method !== "GET").map(nameOf),
    async [Symbol.asyncDispose]() {
      sites.delete(origin);
      await jira[Symbol.asyncDispose]();
    },
  };
}
export type Site = ReturnType<typeof openSite>;
export const nameOf = ({ method, rawPath }: Request) =>
  `${method} ${rawPath.split("/").at(-1)}`;

type Payload<Name extends "reserve" | "consume"> = Parameters<
  EffectHub[Name]
>[0];

/** A Hub's effects in memory, as far as one host sees them. */
function memoryHub(now: () => number, leaseEndsAtMs: number) {
  const known = new Map<
    string,
    {
      asked: Payload<"reserve">;
      state: string;
      seq?: number;
      tip?: string;
      proof?: unknown;
    }
  >();
  const script: {
    refuse?: (action: string) => string | undefined;
    /** Whether the Hub hears how a write ended; it does by default. */
    hears?: () => boolean;
  } = {};
  const at = (id: string) => known.get(id) ?? assert.fail(`no effect ${id}`);
  const hub = {
    async reserve(asked: Payload<"reserve">) {
      const action = "action" in asked.target ? asked.target.action : "launch";
      const code = script.refuse?.(action);
      if (code) throw new HubRefusal(code, "The Hub refused this effect");
      const reservationId = (known.size + 1).toString(16).padStart(32, "0");
      known.set(reservationId, { asked, state: "reserved" });
      return { reservationId, expiresAtMs: leaseEndsAtMs };
    },
    async consume(asked: Payload<"consume">) {
      const { reservationId, invocationId } = asked;
      const effect = at(reservationId);
      Object.assign(effect, {
        state: "possibly-sent",
        seq: asked.journalTipSeq,
        tip: asked.journalTipDigest,
      });
      return {
        ...{ reservationId, invocationId, instanceId: HUB_ID, hostId: "host" },
        effectDigest: effect.asked.effectDigest,
        incarnation: "boot",
        receiptExpiresAtMs: leaseEndsAtMs,
      };
    },
    async status(asked: { reservationId?: string }) {
      const { reservationId } = asked;
      if (!reservationId) throw new HubRefusal("not-found", "No such effect");
      const { state, seq, tip } = at(reservationId);
      return {
        ...{ reservationId, state, serverTimeMs: now() },
        lastAnchoredJournalSeq: seq ?? 0,
        lastAnchoredTipDigest: tip,
      };
    },
    async reconcile(asked: { reservationId: string; resolution: string }) {
      if (script.hears?.() === false)
        throw new HubRefusal("hub-unreachable", "No answer");
      Object.assign(at(asked.reservationId), {
        state: asked.resolution,
        proof: asked,
      });
      return {};
    },
    async abandon({ reservationId }: { reservationId: string }) {
      at(reservationId).state = "abandoned";
    },
    async escalate({ reservationId }: { reservationId: string }) {
      at(reservationId).state = "escalated";
    },
    sentText: () => Promise.resolve(),
  };
  return {
    script,
    hub: hub as unknown as EffectHub,
    /** Each write that the Hub admitted and that was not withdrawn. */
    effects: () =>
      [...known.values()]
        .filter(
          ({ state }) => !["abandoned", "confirmed-absent"].includes(state),
        )
        .map(({ asked, state, proof }) => ({
          action: "action" in asked.target ? asked.target.action : "launch",
          state,
          target: asked.target,
          proof,
        })),
  };
}

/** The settings of a host that serves the stand-in's first project. */
export function settingsFor(url: string, folder: string, change: object = {}) {
  const file = (name: string, text: string) => {
    writeFileSync(join(folder, name), `${text}\n`, { mode: 0o600 });
    return join(folder, name);
  };
  return parseSettings(
    JSON.stringify({
      repositories: [REPO, "sample/docs"],
      tokenFile: file("forge-token", "sample-forge-token"),
      committer: { name: "Jig", email: "jig@example.test" },
      jira: {
        [F.JIRA_INSTANCE]: {
          tokenFile: file("jira-token", F.JIRA_TOKEN),
          accountId: US.accountId,
          api: new URL(url).origin,
          projects: {
            [F.PROJECT_ID]: {
              ...{ repository: REPO, inProgressStatus: "In Progress" },
              ...change,
            },
          },
        },
      },
    }),
  );
}

export interface ClaimerOptions {
  readonly leaseId?: string;
  readonly leaseMs?: number;
  readonly attempt?: number;
  readonly workId?: string;
  readonly repo?: string;
  /** Changes the settings of the served project. */
  readonly project?: object;
  readonly settings?: (settings: PublisherSettings) => PublisherSettings;
  /** The leases that this Hub gave out. */
  readonly known?: readonly string[];
  readonly hubId?: string;
  /** What an earlier process left on disk. */
  readonly record?: JiraClaimRecord;
  readonly ledger?: (
    ledger: EffectLedger,
  ) => Pick<EffectLedger, "performShownLater" | "history">;
}

export function openClaimer(site: Site, options: ClaimerOptions = {}) {
  const { leaseId = leaseOf(1), attempt = 1, hubId = HUB_ID } = options;
  const { leaseMs = LEASE_MS, known = [leaseId] } = options;
  const root = memoryScratchRoot() ?? tmpdir();
  const folder = mkdtempSync(join(root, "jig-jira-claim-"));
  const { now, advance } = site;
  const endsAtMs = now() + leaseMs;
  const memory = memoryHub(now, endsAtMs);
  const identity = { instanceId: HUB_ID, hostId: "host" };
  const journal = openEffectJournal(
    join(folder, "effects.sqlite"),
    join(folder, "guard", "handed-over"),
    identity,
  );
  const { privateKey } = generateKeyPairSync("ed25519");
  const ledger = effectLedger({
    journal,
    hub: memory.hub,
    identity: () => ({ ...identity, incarnation: "boot", key: privateKey }),
    now,
    observe: async () => undefined,
  });
  const read = settingsFor(site.jira.url, folder, options.project);
  const stop = new AbortController();
  const waits: number[] = [];
  const saved: JiraClaimRecord[] = [];
  const told: JiraEvidence[] = [];
  const asked: (readonly string[])[] = [];
  /** What can cut a question to the Hub off. */
  const signals = new Set<AbortSignal | undefined>();
  /** What the Hub answers; a test puts its own words here. */
  const says = {
    facts: { confirmedAtMs: 0, settled: [] } as
      | { confirmedAtMs: number; settled: JiraEvidence[]; stopped?: boolean }
      | undefined,
    hears: () => true,
  };
  const hub: JiraClaimHub = {
    async facts(_, leaseIds, signal) {
      signals.add(signal);
      asked.push(leaseIds);
      return (
        says.facts && {
          stopped: false,
          ...says.facts,
          knownLeaseIds: leaseIds.filter((id) => known.includes(id)),
        }
      );
    },
    async tell(_, evidence, signal) {
      signals.add(signal);
      if (!says.hears()) return "silent";
      told.push(evidence);
      return "taken";
    },
  };
  const record: JiraClaimRecord = options.record ?? {};
  const workId =
    options.workId ?? `issue:${F.JIRA_INSTANCE}:${F.PROJECT_ID}:${ISSUE}`;
  const grant = {
    ...{ workId, attempt, leaseId, endsAtMs, authorityGeneration: 1 },
    ...{ grantRevision: 1, evidenceRevision: 1 },
  } as Grant;
  const common = {
    settings: options.settings?.(read) ?? read,
    offer: { repo: options.repo ?? REPO },
    ...{ grant, hubId, now, record, hub },
    ledger: options.ledger?.(ledger) ?? ledger,
    save: () => void saved.push(structuredClone(record)),
    async wait(ms: number, signal: AbortSignal) {
      assert(!signal.aborted);
      waits.push(ms);
      advance(ms);
    },
  };
  return {
    ...{ folder, ledger, memory, stop, waits, saved, told, asked, says },
    ...{ record, grant, signals },
    history: () => ledger.history(workId, attempt),
    claim: () => claimJiraIssue({ ...common, signal: stop.signal }),
    /** With a signal of its own: the attempt may have been told to stop. */
    async undo(change: Partial<Parameters<typeof undoJiraClaim>[0]> = {}) {
      const undo = {
        ...common,
        signal: new AbortController().signal,
        live: (needsMs = 0) => now() + needsMs < endsAtMs,
        ...change,
      };
      const left = await undoJiraClaim(undo);
      await tellUntold(undo);
      return left;
    },
    [Symbol.dispose]() {
      journal[Symbol.dispose]();
      rmSync(folder, { recursive: true, force: true });
    },
  };
}
export type Claimer = ReturnType<typeof openClaimer>;

/** Somebody else's comment. The stand-in writes comments only as us. */
export function foreignComment(
  site: Site,
  author: object,
  text: string,
  atMs = T0,
  editedAtMs = atMs,
) {
  site.at((request) => {
    if (nameOf(request) !== "GET comment") return undefined;
    const content = [{ type: "text", text }];
    const comment = {
      ...{ id: "9001", author, created: F.jiraTime(atMs) },
      updated: F.jiraTime(editedAtMs),
      body: { type: "doc", content: [{ type: "paragraph", content }] },
    };
    return Response.json({ startAt: 0, total: 1, comments: [comment] });
  });
}

/** A comment written with the Hub's own account, but not by this claim. */
export async function ownComment(site: Site, text: string) {
  const content = [{ type: "paragraph", content: [{ type: "text", text }] }];
  await fetch(
    `${site.jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/comment`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${F.JIRA_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ body: { type: "doc", version: 1, content } }),
    },
  );
}

/** Numbers that look random and are the same in every run. */
export function dice(seed: number) {
  let state = seed * 2_654_435_761;
  const next = () => {
    state = Math.imul(state + 0x6d2b79f5, 1);
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  return {
    chance: (part: number) => next() < part,
    of: <T>(some: readonly T[]): T =>
      some[Math.floor(next() * some.length)] as T,
  };
}

/** Every history entry of the issue, however late Jira shows it. */
export async function wholeHistory(site: Site) {
  site.advance(86_400_000);
  const url = `${site.jira.url}ex/jira/${F.CLOUD_ID}/rest/api/3/issue/${ISSUE}/changelog`;
  site.jira.state.override = undefined;
  const headers = { Authorization: `Bearer ${F.JIRA_TOKEN}` };
  const answer = await fetch(url, { headers });
  const { values } = (await answer.json()) as {
    values: {
      id: string;
      created: string;
      author?: { accountId: string };
      items: { fieldId: string; from: string | null; to: string | null }[];
    }[];
  };
  return values;
}
