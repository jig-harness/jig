// Scope: the command that records a registry trace (registry-trace.ts)
// against a live, disposable GitHub repository: what it accepts, the plan it
// prints before it writes anything, and the file it leaves. It changes the
// repository's rulesets and its branch, so it refuses any repository whose
// name does not say that it is disposable.
import { writeFileSync } from "node:fs";
import { cli, strictOptions } from "../../../lib/cli.ts";
import { fieldsOf } from "../../../packages/hub/src/adapters/source-bindings/answer-fields.ts";
import type { ConfiguredRegistry } from "../../../packages/hub/src/adapters/source-bindings/registry-configuration.ts";
import { locationProblem } from "../../../packages/hub/src/core/source-bindings/registry-location.ts";
import {
  credentialKey,
  defaultGovernor,
} from "../../../plugin/shared/outbound/budget.ts";
import {
  type GitHubFetchOptions,
  githubFetchTransport,
} from "../../../plugin/shared/outbound/github-fetch.ts";
import { recordCall } from "../../../plugin/shared/outbound/ledger.ts";
import { currentMs } from "../../../plugin/shared/time.ts";
import {
  recordRegistryTrace,
  STEPS,
  type TraceTarget,
} from "./registry-trace.ts";
import { type Fetch, type Identity, traceText } from "./trace-requests.ts";

const DISPOSABLE = "jig-disposable-";

const USAGE = `usage: GITHUB_TOKEN=<token> bun tools/packages/source-bindings/record-registry-trace.ts <owner>/${DISPOSABLE}<name> --out <file> [--branch <name>]
The repository must hold at least one commit, and the token must administer it. The branch (registry when left out) must not be the default one.`;

/** What the command reaches outside itself. */
export interface TraceCommand {
  fetch: Fetch;
  /** How the governed transport keeps its budget, its ledger and its time. */
  transport: Pick<
    GitHubFetchOptions,
    "governor" | "record" | "caller" | "now" | "wait"
  >;
  nowMs: () => number;
  print: (line: string) => void;
  write: (file: string, text: string) => void;
}

function parsed(args: string[]): { target: TraceTarget; out: string } | null {
  const { values, positionals } = strictOptions(
    {
      args,
      options: {
        out: { type: "string" },
        branch: { type: "string", default: "registry" },
      },
      allowPositionals: true,
    },
    USAGE,
  );
  const [slug, ...others] = positionals;
  const [owner, repository, ...rest] = slug?.split("/") ?? [];
  if (!owner || !repository || !values.out) return null;
  return rest.length + others.length === 0
    ? { target: { owner, repository, branch: values.branch }, out: values.out }
    : null;
}

/** The repository at that name as the adapter's configuration, read from GitHub itself, and what of it a trace leaves out. */
async function identified(
  { owner, repository, branch }: TraceTarget,
  transport: ReturnType<typeof githubFetchTransport>,
  nowMs: () => number,
): Promise<{ registry: ConfiguredRegistry; identity: Identity } | string> {
  const called = await transport.rest({
    path: `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`,
    signal: new AbortController().signal,
    deadlineAt: nowMs() + 10_000,
  });
  if (!called.ok) return called.failure.reason;
  const found = fieldsOf(JSON.parse(called.value.body)) ?? {};
  // GitHub keeps a default branch from deletion by itself, so a refusal there
  // would not show that the ruleset works.
  if (found.default_branch === branch)
    return `${branch} is its default branch: name another`;
  const repositoryId = String(found.id);
  const ownerId = String(fieldsOf(found.owner)?.id);
  const location = {
    ...{ forgeId: "github.com", owner, ownerId, repository, branch },
    trackerInstanceIds: [],
    provenance: "operator-config" as const,
  };
  const problem = locationProblem(location);
  if (problem !== null) return problem;
  return {
    registry: { location, repositoryId, rulesetAttestations: [] },
    identity: [
      [String(found.node_id), "<repository-node-id>"],
      [owner, "<owner>"],
      [ownerId, "<owner-id>"],
      [repositoryId, "<repository-id>"],
    ],
  };
}

/** Records one trace: 0 when every step behaved as expected, 1 when one did not, 2 when nothing could be recorded. */
export async function recordTrace(
  args: string[],
  token: string,
  command: TraceCommand,
): Promise<number> {
  const { print, nowMs } = command;
  const asked = parsed(args);
  if (asked === null || token === "") {
    print(USAGE);
    return 2;
  }
  const { target, out } = asked;
  const name = `${target.owner}/${target.repository}`;
  if (!target.repository.startsWith(DISPOSABLE)) {
    print(
      `${name} is not changed: the name of a disposable repository starts with ${DISPOSABLE}`,
    );
    return 2;
  }
  const transport = (fetch: Fetch) =>
    githubFetchTransport({
      ...command.transport,
      fetch,
      token: () => token,
      credential: credentialKey("github", token),
    });
  const found = await identified(target, transport(command.fetch), nowMs);
  if (typeof found === "string") {
    print(`${name} is not changed: ${found}`);
    return 2;
  }
  print(`This changes ${name}, its rulesets and its branch ${target.branch}:`);
  for (const [index, step] of STEPS.entries())
    print(`${index + 1}. ${step.name}: ${step.expected}.`);
  const trace = await recordRegistryTrace({
    target,
    registry: found.registry,
    fetch: command.fetch,
    transport,
    nowMs,
    told: ({ step, held, found: seen }) =>
      print(held ? `held: ${step}` : `FAILED: ${step} ${JSON.stringify(seen)}`),
  });
  const text = traceText(trace, [[token, "<token>"], ...found.identity]);
  if (text === null) {
    print("no trace is written: it still names the owner or the repository");
    return 2;
  }
  command.write(out, text);
  print(`${out}: ${trace.held ? "every step held" : "a step did not hold"}`);
  return trace.held ? 0 : 1;
}

if (import.meta.main)
  cli(() =>
    recordTrace(process.argv.slice(2), process.env.GITHUB_TOKEN ?? "", {
      fetch: (url, init) => fetch(url, init),
      transport: {
        governor: defaultGovernor(),
        record: recordCall,
        caller: "record-registry-trace",
      },
      nowMs: currentMs,
      print: console.log,
      write: writeFileSync,
    }),
  );
