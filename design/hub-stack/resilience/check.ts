import { strict as assert } from "node:assert";

// One held key. The log retains old replies indefinitely for adversarial replay.
type Permit = {
  owner: string;
  epoch: number;
  generation: number;
  expires: number;
};
type State = {
  now: number;
  epoch: number;
  generation: number;
  due: number;
  lease: Permit | null;
  history: Permit[];
  orphaned: boolean;
  expiredOrphan: boolean;
};
type Fault = "none" | "overwrite" | "epoch" | "generation" | "expiry";
type Step = {
  event: string;
  next?: State;
  violation?: string;
  closed?: boolean;
};

function* steps(s: State, fault: Fault): Generator<Step> {
  const { epoch, now, lease } = s;
  yield { event: "tick", next: { ...s, now: now + 1 } };
  if (lease && !s.orphaned) {
    // The restarted scheduler reloads the durable lease, losing its continuation.
    yield { event: "restart", next: { ...s, orphaned: true } };
  }
  if (epoch === 0) {
    // Recovery fences old senders. A new epoch may reuse generation numbers.
    yield {
      event: "restore",
      next: {
        ...s,
        epoch: 1,
        generation: 0,
        lease: null,
        orphaned: false,
        due: now + 1,
      },
    };
  }
  yield* grants(s, fault);
  if (!lease) return;
  if (now >= lease.expires) {
    yield {
      event: "expire",
      next: {
        ...s,
        lease: null,
        orphaned: false,
        due: now + 1,
        expiredOrphan: s.expiredOrphan || s.orphaned,
      },
    };
  }
  if (!s.orphaned) yield* replies(s, lease, fault);
}

function* grants(s: State, fault: Fault): Generator<Step> {
  const { epoch, generation, now, lease } = s;
  if (now >= s.due && (!lease || fault === "overwrite")) {
    for (const owner of ["A", "B"]) {
      const permit = {
        owner,
        epoch,
        generation: generation + 1,
        expires: now + 2,
      };
      yield {
        event: `grant ${owner}`,
        next: {
          ...s,
          lease: permit,
          generation: permit.generation,
          history: [...s.history, permit],
        },
        ...(lease && now < lease.expires
          ? { violation: "overlapping leases" }
          : {}),
      };
    }
  }
}

function matches(s: State, lease: Permit, reply: Permit, fault: Fault) {
  return (
    reply.owner === lease.owner &&
    (fault === "epoch" || reply.epoch === s.epoch) &&
    (fault === "generation" || reply.generation === s.generation) &&
    (fault === "expiry" || s.now < lease.expires)
  );
}

function* replies(s: State, lease: Permit, fault: Fault): Generator<Step> {
  const { now } = s;
  for (const [i, reply] of s.history.entries()) {
    if (!matches(s, lease, reply, fault)) continue;
    // Independent oracle: only the last grant is live, up to its own expiry.
    const stale = i !== s.history.length - 1 || now >= reply.expires;
    if (stale) {
      yield { event: `success #${i + 1}`, violation: "stale close" };
    } else {
      yield { event: `success #${i + 1}`, closed: true };
      yield {
        event: `failure #${i + 1}`,
        next: { ...s, lease: null, orphaned: false, due: now + 1 },
      };
    }
  }
}

function explore(fault: Fault) {
  const initial: State = {
    now: 0,
    epoch: 0,
    generation: 0,
    due: 0,
    lease: null,
    history: [],
    expiredOrphan: false,
    orphaned: false,
  };
  const queue = [{ state: initial, path: [] as string[] }];
  const seen = new Set([JSON.stringify(initial)]);
  function enqueue(state: State | undefined, path: string[]) {
    if (!state) return;
    const key = JSON.stringify(state);
    if (seen.has(key)) return;
    seen.add(key);
    queue.push({ state, path });
  }
  let recovery = false;
  for (const { state, path } of queue) {
    if (path.length >= 9) continue;
    for (const step of steps(state, fault)) {
      const trace = [...path, step.event];
      if (step.violation) return `${step.violation}: ${trace.join(" → ")}`;
      if (step.closed && state.expiredOrphan) recovery = true;
      enqueue(step.next, trace);
    }
  }
  assert.ok(recovery, "must reach success after restart and expiry");
  console.log(`${seen.size} distinct nonterminal states through 9 transitions`);
  return null;
}

assert.equal(explore("none"), null);
for (const fault of ["overwrite", "epoch", "generation", "expiry"] as const) {
  const witness = explore(fault);
  assert.ok(witness, `missed ${fault} fault`);
  console.log(fault, witness);
}
