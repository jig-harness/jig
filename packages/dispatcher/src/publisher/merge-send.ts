import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  isPublisherMergeReply,
  type PublisherMergeReply,
  type PublisherMergeRequest,
} from "@jig/protocol/contract";
import { randomId } from "@jig/protocol/hub-client";
import type { HostHub } from "../host/hub.ts";
import type { HostConfig } from "../host/config.ts";
import {
  type AllowedMethods,
  mergeGithub,
  type MergeMethod,
  type Target,
} from "./merge-github.ts";
import { privateFiles, proveMergeIsolation } from "./merge-proof.ts";
import type { ReportingMerge, SendingMerge } from "./merge-settings.ts";
import { ownerOf, SettingsProblem } from "./owner-files.ts";
import { type PublisherSettings, readToken, tokenUse } from "./settings.ts";

type Ask = (
  payload: PublisherMergeRequest["payload"],
  requestSignal?: AbortSignal,
) => Promise<PublisherMergeReply["payload"]>;
type Forge = ReturnType<typeof mergeGithub>;
type Log = (event: string, details: object) => void;

/** What the owner of the host needs to find one merge on GitHub. */
const named = ({ requestId, repo, prNumber, headSha }: Target) => ({
  requestId,
  repo,
  prNumber,
  headSha,
});

/** An owner's merge token, which no other owner and no publisher has. */
async function mergeToken(
  settings: PublisherSettings,
  merge: SendingMerge,
  owner: string,
): Promise<string> {
  const token = readToken(merge.tokenFiles[owner] ?? "");
  if (merge.identity === "publisher") return token;
  const own = readToken(settings.tokenFiles[owner] ?? "");
  // A file of another owner without a usable token turns off only that owner.
  const others = await Promise.allSettled(
    [settings.tokenFiles, merge.tokenFiles]
      .flatMap((files) => Object.entries(files))
      .filter(([name]) => name !== owner)
      .map(async ([, file]) => readToken(file)),
  );
  if (
    token === own ||
    others.some((read) => read.status === "fulfilled" && read.value === token)
  )
    throw new SettingsProblem(
      "The merge App must use a separate credential for each owner",
    );
  return token;
}

interface OwnerState {
  readonly owner: string;
  /** Undefined while the owner's token cannot be used. */
  readonly token?: string;
  /** Why the owner gets no merge. */
  readonly problem?: string;
  /** An agent may reach this owner's token file or the dashboard's session. */
  readonly exposed: boolean;
}

/** Whether no agent can reach a merge token file or the dashboard's session,
 * proved for each file once a minute. */
function isolationOf(
  config: HostConfig,
  merge: SendingMerge,
  now: () => number,
) {
  const proofs = new Map<string, { at: number; isolated: boolean }>();
  return async (file: string, signal: AbortSignal): Promise<boolean> => {
    const last = proofs.get(file);
    if (last && now() - last.at < 60_000) return last.isolated;
    const isolated = await proveMergeIsolation(
      config,
      merge,
      [...privateFiles(merge), file],
      signal,
    );
    proofs.set(file, { at: now(), isolated });
    return isolated;
  };
}

/** Logs each owner's state when it changes. */
function ownerLog(log: Log) {
  const said = new Map<string, string>();
  return (owner: string, problem = "") => {
    if (said.get(owner) === problem) return;
    said.set(owner, problem);
    if (problem) log("merge-off", { owner, reason: problem });
    else log("merge-ready", { owner });
  };
}

/** Logs why a merge waits once, not at every look at it. */
function waitLog(log: Log): Log {
  const said = new Map<string, string>();
  return (event, details) => {
    if (event === "merge-waiting") {
      const { requestId, code } = details as Target & { code: string };
      if (said.get(requestId) === code) return;
      remember(said, requestId, code);
    }
    log(event, details);
  };
}

function remember(said: Map<string, string>, key: string, value: string) {
  said.delete(key);
  said.set(key, value);
  const oldest = said.size > 256 ? said.keys().next().value : undefined;
  if (oldest !== undefined) said.delete(oldest);
}

/** Tells the Hub why a merge waits once for each new reason. A reservation
 * drops the Hub's reason, so it is told again after one. An older Hub
 * refuses the step; its page then says only that the merge is in line. */
export function waitTeller(told: Map<string, string>, ask: Ask): Ask {
  return async (payload, requestSignal) => {
    if (payload.step === "reserve") told.delete(payload.requestId);
    if (payload.step !== "waiting") return ask(payload, requestSignal);
    if (told.get(payload.requestId) === payload.reason) return { step: "idle" };
    const reply = await ask(payload, requestSignal);
    remember(told, payload.requestId, payload.reason);
    return reply;
  };
}

const reasonOf = (error: unknown, otherwise: string) =>
  error instanceof SettingsProblem ? error.message : otherwise;

/** Reads each owner's merge token. One that cannot be used turns off only its
 * owner. One that an agent may reach leaves the whole host without isolation. */
function ownerStates(
  config: HostConfig,
  settings: PublisherSettings,
  merge: SendingMerge,
  now: () => number,
) {
  const isIsolated = isolationOf(config, merge, now);
  async function stateOf(
    owner: string,
    file: string,
    signal: AbortSignal,
  ): Promise<OwnerState> {
    let token: string | undefined;
    let problem: string | undefined;
    try {
      token = await mergeToken(settings, merge, owner);
    } catch (error) {
      problem = reasonOf(error, "The merge token cannot be read");
    }
    // A file that is not there holds nothing that an agent could reach.
    const exposed =
      (token !== undefined || existsSync(file)) &&
      !(await isIsolated(file, signal));
    return {
      owner,
      exposed,
      ...(token === undefined ? {} : { token }),
      ...(problem === undefined ? {} : { problem }),
    };
  }
  return async (signal: AbortSignal): Promise<readonly OwnerState[]> => {
    const states = await Promise.all(
      Object.entries(merge.tokenFiles).map(([owner, file]) =>
        stateOf(owner, file, signal),
      ),
    );
    const exposed = states.filter((state) => state.exposed);
    if (!exposed.length) return states;
    const problem = `An agent could reach the dashboard's session or the merge token of ${exposed.map(({ owner }) => owner).join(" and ")}`;
    return states.map((state) => ({ ...state, problem }));
  };
}

function askHub(hub: HostHub, signal: AbortSignal): Ask {
  return async (payload, requestSignal = signal) =>
    (
      await hub.client.signed(
        "/v1/merge/send",
        {
          kind: "merge.send",
          v: 1,
          id: randomId(),
          payload,
        } as PublisherMergeRequest,
        hub.self(),
        isPublisherMergeReply,
        { signal: requestSignal },
      )
    ).payload;
}

/** A host that sends no merges proves once a minute that no agent can reach
 * the dashboard or its browser's state, and tells the Hub so. It is never
 * offered a merge. */
function reportingCycle(
  config: HostConfig,
  merge: ReportingMerge,
  hub: HostHub,
  now: () => number,
  log: Log,
) {
  let last: { at: number; problem: string } | undefined;
  let said: string | undefined;
  return async (signal: AbortSignal) => {
    if (!last || now() - last.at >= 60_000) {
      let problem = "";
      try {
        if (
          !(await proveMergeIsolation(
            config,
            merge,
            privateFiles(merge),
            signal,
          ))
        )
          problem = "An agent could reach the dashboard or its browser's state";
      } catch {
        problem = "The browser's state cannot be read";
      }
      last = { at: now(), problem };
    }
    const { problem } = last;
    if (!signal.aborted && said !== problem) {
      said = problem;
      log(problem ? "merge-off" : "merge-isolated", {
        ...(problem ? { reason: problem } : {}),
        send: false,
      });
    }
    await askHub(
      hub,
      signal,
    )({
      step: "report",
      isolated: !problem,
      dashboardOrigin: merge.dashboardOrigin,
    });
  };
}

/** Called by the host while its attempt slot is idle. No agent or attempt
 * lease is used. A consumed but unanswered send comes back only as verify. */
export function publisherMergeCycle(
  config: HostConfig,
  settings: PublisherSettings,
  hub: HostHub,
  now: () => number,
  log: Log,
) {
  const merge = settings.merge;
  if (!merge) return undefined;
  if (!merge.send) return reportingCycle(config, merge, hub, now, log);
  const readOwners = ownerStates(config, settings, merge, now);
  const say = ownerLog(log);
  const tell = waitLog(log);
  const told = new Map<string, string>();
  let nextRepository = 0;
  const cursors = new Map<string, string>();
  const sentMethods = new Map<string, MergeMethod>();
  const repositories = [...new Set(settings.repositories)];
  return async (signal: AbortSignal) => {
    const toHub = waitTeller(told, askHub(hub, signal));
    const ask: Ask = async (payload, requestSignal = signal) => {
      const reply = await toHub(payload, requestSignal);
      const repo = payload.step === "poll" ? payload.forRepository : undefined;
      if (repo) {
        const next =
          reply.step === "prepare" || reply.step === "verify"
            ? reply.target.requestId
            : reply.step === "idle"
              ? reply.nextRequestId
              : undefined;
        if (next) cursors.set(repo, next);
        else cursors.delete(repo);
      }
      return reply;
    };
    const forRepository = repositories[nextRepository];
    const afterRequestId = forRepository && cursors.get(forRepository);
    const poll = {
      step: "poll",
      identity: merge.identity,
      dashboardOrigin: merge.dashboardOrigin,
      repositories,
      ...(forRepository ? { forRepository } : {}),
      ...(afterRequestId ? { afterRequestId } : {}),
    } as const;
    nextRepository = (nextRepository + 1) % repositories.length;
    let frontSecretDigest: string;
    let states: readonly OwnerState[];
    try {
      frontSecretDigest = `sha256:${createHash("sha256").update(readToken(merge.frontSecretFile)).digest("hex")}`;
      states = await readOwners(signal);
    } catch (error) {
      const problem = `The dashboard's private files or the proof of isolation: ${reasonOf(error, "unusable")}`;
      if (!signal.aborted)
        for (const owner of Object.keys(merge.tokenFiles)) say(owner, problem);
      await ask({ ...poll, isolated: false });
      throw error;
    }
    if (!signal.aborted)
      for (const { owner, problem } of states) say(owner, problem);
    const owners = new Map(states.map((state) => [state.owner, state]));
    // The hub offers merges only in the repositories it is told of here.
    const ready = repositories.filter((repo) => {
      const state = owners.get(ownerOf(repo));
      return state !== undefined && state.problem === undefined;
    });
    const forge = mergeGithub({
      api: settings.forge.api,
      identity: merge.identity,
      sentMethods,
      token(repo) {
        const token = owners.get(ownerOf(repo))?.token;
        if (token === undefined)
          throw new SettingsProblem(`No merge token can be used for ${repo}`);
        return token;
      },
      issueToken: (repo) => tokenUse.for(settings, repo)(),
    });
    await sendMergeTick(
      forge,
      ask,
      ready.length
        ? { ...poll, repositories: ready, isolated: true, frontSecretDigest }
        : { ...poll, isolated: false, frontSecretDigest },
      signal,
      tell,
      now,
    );
  };
}

async function observe(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
  signal: AbortSignal,
  log: Log,
  method?: MergeMethod,
) {
  const outcome = await forge.observe(target, method, signal);
  log(`merge-${outcome?.kind ?? "unconfirmed"}`, named(target));
  if (outcome)
    await ask({
      step: "settle",
      requestId: target.requestId,
      reservation,
      outcome,
    });
}

export async function sendMergeTick(
  forge: Forge,
  ask: Ask,
  poll: Extract<PublisherMergeRequest["payload"], { step: "poll" }>,
  signal: AbortSignal,
  log: Log = () => undefined,
  now: () => number = Date.now,
) {
  const attempt = AbortSignal.any([signal, AbortSignal.timeout(25_000)]);
  const offer = await ask(poll);
  if (offer.step === "verify") {
    await observe(forge, ask, offer.target, offer.reservation, attempt, log);
    return;
  }
  if (offer.step !== "prepare" || !poll.isolated || signal.aborted) return;
  const { target } = offer;
  if (!poll.repositories.includes(target.repo)) return;
  const { requestId } = target;
  const read = await forge.inspect(target, attempt);
  if (read.kind === "access-ended") {
    await ask({ step: "access-ended", requestId });
    return;
  }
  if (read.kind !== "ready") {
    log("merge-waiting", {
      ...named(target),
      code: read.code,
      ...(read.reason ? { reason: read.reason } : {}),
    });
    // The merge waits either way; an older Hub refuses the step.
    await ask({ step: "waiting", requestId, reason: read.code }).catch(
      (error: unknown) =>
        log("merge-wait-untold", {
          ...named(target),
          code: read.code,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
    return;
  }
  const reserved = await ask({
    step: "reserve",
    requestId,
    evidence: read.evidence,
  });
  if (reserved.step !== "reserved") return;
  const { reservation } = reserved;
  if (signal.aborted) return;
  // The monotonic clock stops while the machine sleeps, so the wall clock is
  // checked as well: a host that wakes late must not send.
  const started = { monotonic: performance.now(), wall: now() };
  const admitted = await ask({
    step: "consume",
    requestId,
    reservation,
    evidence: read.evidence,
  });
  if (admitted.step !== "admitted" || admitted.reservation !== reservation)
    return;
  await handoff(
    forge,
    ask,
    target,
    reservation,
    read,
    started,
    attempt,
    log,
    now,
  );
}

async function handoff(
  forge: Forge,
  ask: Ask,
  target: Target,
  reservation: string,
  read: {
    readonly evidence: string;
    readonly method: MergeMethod;
    readonly allowed: AllowedMethods;
  },
  started: { readonly monotonic: number; readonly wall: number },
  signal: AbortSignal,
  log: Log,
  now: () => number,
) {
  const { requestId } = target;
  // This is the last read before the single, head-pinned HTTP handoff.
  const final = signal.aborted
    ? ({ kind: "waiting", code: "github-unread" } as const)
    : await forge.inspect(target, signal);
  if (final.kind === "access-ended") {
    await ask(
      {
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "access-ended" },
      },
      AbortSignal.timeout(2_000),
    );
    return;
  }
  if (
    final.kind !== "ready" ||
    final.evidence !== read.evidence ||
    final.method !== read.method ||
    final.allowed.merge !== read.allowed.merge ||
    final.allowed.squash !== read.allowed.squash ||
    performance.now() - started.monotonic > 25_000 ||
    now() - started.wall > 25_000 ||
    signal.aborted
  ) {
    await ask(
      {
        step: "settle",
        requestId,
        reservation,
        outcome: { kind: "not-sent" },
      },
      AbortSignal.timeout(2_000),
    );
    return;
  }
  log("merge-sending", { ...named(target), method: final.method });
  const outcome = await forge.send(
    target,
    {
      method: final.method,
      ...(final.title === undefined ? {} : { title: final.title }),
    },
    signal,
  );
  if (outcome) {
    log(`merge-${outcome.kind}`, named(target));
    await ask({ step: "settle", requestId, reservation, outcome });
    return;
  }
  await observe(forge, ask, target, reservation, signal, log, final.method);
}
