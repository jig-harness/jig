import { parentPort, workerData } from "node:worker_threads";
import { edenGC, gcAndSweep } from "bun:jsc";
import { openThreadClock } from "../../lib/test-helpers/thread-clock.ts";
import { agentText } from "../../packages/dispatcher/src/publisher/jira-agent-text.ts";
import { Defect } from "../../plugin/shared/outcome.ts";
import {
  type GrowthKind,
  doc,
  growthCases,
} from "./publisher-jira-agent-text-fixtures.ts";

export function documentWork(document: ReturnType<typeof doc>) {
  let reads = 0;
  const proxies = new WeakMap<object, object>();
  const handler: ProxyHandler<object> = {
    get(target, key, receiver) {
      reads += 1;
      if (key === "constructor" && Array.isArray(target))
        return arrayConstructor;
      const value: unknown = Reflect.get(target, key, receiver);
      if (value === null || typeof value !== "object") return value;
      const cached = proxies.get(value);
      if (cached) return cached;
      const proxy = new Proxy(value, handler);
      proxies.set(value, proxy).set(proxy, proxy);
      return proxy;
    },
  };
  // Count reads from arrays produced by map, including extracted marks.
  const arrayConstructor = {
    [Symbol.species]: new Proxy(Array, {
      construct(target, args) {
        const proxy = new Proxy(Reflect.construct(target, args), handler);
        proxies.set(proxy, proxy);
        return proxy;
      },
    }),
  };
  const length = agentText(new Proxy(document, handler)).length;
  return { reads, length };
}

function threadWork(small: unknown, large: unknown, kind: GrowthKind) {
  const growsByNodes = kind !== "strings";
  using clock = openThreadClock();
  const renders = growsByNodes ? 1 : 2;
  const sample = (document: unknown) => {
    // Reclaim promoted objects before recording a node sample.
    if (growsByNodes) gcAndSweep();
    else edenGC();
    const started = clock.read();
    for (let turn = 0; turn < renders; turn += 1) agentText(document);
    return clock.read() - started;
  };
  agentText(small);
  agentText(large);

  const pairs: [small: number, large: number][] = [];
  // Compare adjacent samples so a change in CPU throughput has less effect.
  // Alternating the order reduces any consistent first-render advantage.
  const pairCount = { strings: 9, leaves: 7, trees: 5 }[kind];
  for (let pair = 0; pair < pairCount; pair += 1) {
    if (pair % 2 === 0) pairs.push([sample(small), sample(large)]);
    else {
      const largeWork = sample(large);
      pairs.push([sample(small), largeWork]);
    }
  }
  if (!pairs.every(([one, four]) => one > 0 && four > 0))
    throw new Defect("Jira renderer CPU sample did not advance");
  const ratios = pairs.map(([one, four]) => four / one).sort((a, b) => a - b);
  return ratios[Math.floor(ratios.length / 2)] ?? Number.POSITIVE_INFINITY;
}

export type DocumentCounts = ReturnType<typeof documentWork>;
export type WorkKind = "cpu" | "counts";
export type WorkValue = number | [DocumentCounts, DocumentCounts];
export type WorkResult = [name: string, value: WorkValue];

if (parentPort && workerData?.job === "jira-document-work") {
  const { kind, names, size } = workerData as {
    kind: WorkKind;
    names: string[];
    size: number;
  };
  const fixtures = new Map(
    growthCases.map((fixture) => [fixture[0], fixture] as const),
  );
  for (const name of names) {
    const fixture = fixtures.get(name);
    if (!fixture) throw new Defect(`Unknown growth fixture: ${name}`);
    const [, of, growth] = fixture;
    const small = doc(of(size));
    const large = doc(of(4 * size));
    const result: WorkResult = [
      name,
      kind === "cpu"
        ? threadWork(small, large, growth)
        : [documentWork(small), documentWork(large)],
    ];
    parentPort.postMessage(result);
  }
}
