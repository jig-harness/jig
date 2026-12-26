// Scope: what the Hub, the host and its publisher last did in the Linear test
// world, told on stderr when a test comes near its limit. A test that is cut off
// there shows nothing else of where it stood still. No request's content is told.
// A reason can be free text, cut short: this world holds only made-up values.
import { join } from "node:path";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import type { HubHandler } from "../../packages/hub/src/server/types.ts";
import { isRecord } from "../../plugin/shared/guards.ts";

const LAST = 15;
const LONGEST = 200;

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** The refusal in a reply of the Hub, if it is one. */
function codeIn(message: unknown): string {
  const payload = isRecord(message) ? message.payload : undefined;
  return isRecord(payload) ? textOf(payload.code) : "";
}

/** The parts of a host's log line that say what it does and waits for. */
function eventIn(line: string): string {
  try {
    const raw: unknown = JSON.parse(line);
    if (isRecord(raw))
      return ["event", "attempt", "effectKind", "for", "state", "reason"]
        .filter((name) => raw[name] !== undefined)
        .map((name) => `${name}=${String(raw[name]).slice(0, LONGEST)}`)
        .join(" ");
  } catch {
    // Not a log line.
  }
  return "a line that is no event";
}

export function openTrace(stateDir: string) {
  const startedAt = performance.now();
  const seconds = (at = performance.now()) =>
    `${((at - startedAt) / 1_000).toFixed(1)} s`;
  const hubLines: string[] = [];
  const hostLines: string[] = [];
  const open = new Map<object, string>();
  let step = "the test world opens";
  let stepAt = startedAt;

  function add(lines: string[], line: string) {
    lines.push(`${seconds()} ${line}`);
    if (lines.length > LAST) lines.shift();
  }

  /** What a part shows, or why it can't be read. */
  function shown(read: () => readonly string[]): readonly string[] {
    try {
      return read();
    } catch (error) {
      return [`unreadable: ${String(error)}`];
    }
  }

  const publications = () =>
    openPublications(join(stateDir, "publisher"))
      .waiting()
      .map(
        ({ prepared, approved, waiting }) =>
          `attempt ${prepared.attempt}: approved=${approved} ` +
          (waiting
            ? `waits for ${waiting.for}: ${waiting.reason.slice(0, LONGEST)}`
            : "waits for nothing"),
      );

  const report = () =>
    [
      `The Linear test world after ${seconds()}`,
      `step since ${seconds(stepAt)}: ${step}`,
      ...(
        [
          ["Hub, still open", () => [...open.values()]],
          ["Hub, last answers", () => hubLines],
          ["host, last lines", () => hostLines],
          ["publisher, unfinished", publications],
        ] as const
      ).flatMap(([title, read]) => [
        `${title}:`,
        ...shown(read).map((line) => `  ${line}`),
      ]),
    ].join("\n");

  return {
    enter(name: string) {
      step = name;
      stepAt = performance.now();
    },
    host: (line: string) => add(hostLines, eventIn(line)),
    note: (line: string) => add(hostLines, line),
    /** Note when the Hub takes a host's request and how it answers. */
    watched:
      (kind: string, handle: HubHandler): HubHandler =>
      async (request) => {
        const key = {};
        const from = performance.now();
        open.set(key, `${kind} since ${seconds(from)}`);
        let end = "failed";
        try {
          const reply = await handle(request);
          end = `${reply.status} ${codeIn(reply.message)}`.trimEnd();
          return reply;
        } finally {
          open.delete(key);
          const ms = Math.round(performance.now() - from);
          add(hubLines, `${kind}: ${end}, ${ms} ms`);
        }
      },
    report,
    /** Tell the report at each of these times, until disposed. Two of them show
     * whether the test still moved. */
    tellAt(...timesMs: readonly number[]): Disposable {
      // A report that is not due yet keeps no test process running.
      const timers = timesMs.map((ms) =>
        setTimeout(() => console.error(report()), ms).unref(),
      );
      return {
        [Symbol.dispose]() {
          for (const timer of timers) clearTimeout(timer);
        },
      };
    },
  };
}

export type Trace = ReturnType<typeof openTrace>;
