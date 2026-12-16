/**
 * Synthetic cases, responses and a loopback provider for the judge and run
 * tests. The provider keeps every request it is sent, so a test can say that
 * none arrived.
 */
import { Defect } from "../../plugin/shared/outcome.ts";
import { canonicalJson, digestOf, sha256 } from "./canonical.ts";
import type { CaseManifest, CaseSnapshot, StagedFile } from "./contract.ts";
import { type FrozenCheck, parseCheckResponse } from "./responses.ts";
import { policyDigest, type SanitizePolicy } from "./sanitize.ts";
import { INSTANCE, MODEL, REPOSITORY, REVISION } from "./test-host.ts";

export const STUDY = "pilot";

/** A marker no request may carry, which JSON writes another way than it reads. */
export const MARKER = [
  "outside",
  'marker "quoted"',
  "back\\slash",
  "line\nend",
].join("-");

export const POLICY: SanitizePolicy = { version: 1, exact: [MARKER] };
const POLICY_DIGEST = policyDigest(POLICY);

/** A staged file holding `text`, recorded under its own digest. */
export function staged(path: string, text: string): StagedFile {
  const bytes = new TextEncoder().encode(text);
  return { path, bytes, sha256: sha256(bytes) };
}

export const INSTRUCTIONS = staged(
  "judge.md",
  "Weigh each finding against the evidence of the case.",
);

/** A complete case whose evidence is `facts`, one record for each name. */
export function caseSnapshot(
  name = "T",
  facts: Record<string, unknown> = {
    changed_paths: ["services/example/main.ts"],
    test_ownership: { "services/example": null },
  },
  over: Partial<CaseManifest> = {},
): CaseSnapshot {
  const observedAt = "2026-12-16T00:00:00.000Z";
  const contents = new Map(
    Object.entries(facts).map(([id, value]) => [id, canonicalJson(value)]),
  );
  const manifest: CaseManifest = {
    version: 1,
    study: STUDY,
    instance: INSTANCE,
    case: name,
    repository: REPOSITORY,
    base: "f".repeat(40),
    head: REVISION,
    scope: "services/example",
    observedAt,
    sanitizer: POLICY_DIGEST,
    evidence: [...contents].map(([id, text]) => ({
      id,
      readerVersion: "1",
      repository: REPOSITORY,
      revision: REVISION,
      scope: "services/example",
      observedAt,
      digest: sha256(text),
      bytes: Buffer.byteLength(text),
      coverage: "complete",
      gap: null,
    })),
    status: "complete",
    missing: [],
    ...over,
  };
  return { manifest, digest: digestOf(manifest), contents };
}

/** What a check of case `name` answers: one finding on the case's test ownership. */
export function checkText(
  name = "T",
  claim = "No area owns the tests.",
): string {
  return JSON.stringify({
    version: 1,
    case: name,
    status: "complete",
    findings: [
      {
        id: "B",
        kind: "full-suite",
        scope: "services/example",
        cause: "missing-test-owner",
        evidence: ["changed_paths", "test_ownership"],
        claim,
        recommendation: "Narrow the selection.",
      },
    ],
  });
}

/** The frozen form of `checkText`. */
export function frozenCheck(snapshot: CaseSnapshot): FrozenCheck {
  const { manifest } = snapshot;
  const parsed = parseCheckResponse(checkText(manifest.case), manifest, POLICY);
  if (!parsed.ok) throw new Defect(parsed.failure.reason);
  return parsed.value;
}

/** What a judge answers about `checkText`'s finding. */
export function judgeText(name = "T"): string {
  return JSON.stringify({
    version: 1,
    case: name,
    status: "complete",
    dispositions: [
      {
        id: "B",
        decision: "dismiss",
        evidence: ["changed_paths"],
        reason: "A shared dependency requires every test.",
      },
    ],
    additions: [],
  });
}

/** A provider's whole answer, with `over` in place of its own fields. */
export function answer(
  text: string,
  over: Record<string, unknown> = {},
): Response {
  return Response.json({
    id: "msg_example",
    type: "message",
    role: "assistant",
    model: MODEL,
    content: [
      { type: "thinking", thinking: "", signature: "example" },
      { type: "text", text },
    ],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 1_000,
      output_tokens: 300,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      service_tier: "standard",
      inference_geo: "global",
    },
    ...over,
  });
}

export interface Provider {
  url: string;
  /** Every request that arrived, its body as text. */
  requests: { path: string; headers: Record<string, string>; body: string }[];
  /** How the next requests are answered: the case each names is read from its body. */
  respond: (name: string) => Response | Promise<Response>;
  stop(): Promise<void>;
}

/** The case a request's message is about. */
function caseOf(body: string): string {
  const { messages } = JSON.parse(body);
  return JSON.parse(messages[0].content).case;
}

/** A loopback server that answers as the judge's provider does. */
export function provider(): Provider {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 60,
    async fetch(request) {
      const body = await request.text();
      self.requests.push({
        path: new URL(request.url).pathname,
        headers: Object.fromEntries(request.headers),
        body,
      });
      return self.respond(caseOf(body));
    },
  });
  const self: Provider = {
    url: `http://127.0.0.1:${server.port}`,
    requests: [],
    respond: (name) => answer(judgeText(name)),
    stop: () => server.stop(true),
  };
  return self;
}

/** A loopback server that reads each request to its end and then resets the connection; it counts what it read. */
export function resettingProvider(): {
  url: string;
  read(): number;
  stop(): void;
} {
  let whole = 0;
  const server = Bun.listen<{ text: string }>({
    port: 0,
    hostname: "127.0.0.1",
    socket: {
      open(socket) {
        socket.data = { text: "" };
      },
      data(socket, chunk) {
        socket.data.text += chunk.toString("utf8");
        const [head = "", body] = socket.data.text.split("\r\n\r\n");
        const length = Number(/content-length: (\d+)/i.exec(head)?.[1]);
        if (body === undefined || Buffer.byteLength(body) < length) return;
        whole += 1;
        socket.terminate();
      },
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    read: () => whole,
    stop: () => server.stop(true),
  };
}
