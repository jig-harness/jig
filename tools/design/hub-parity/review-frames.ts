/**
 * The protocol frames a review replay exchanges, checked against the real
 * schemas and the shared semantic rules.
 */
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../../lib/record.ts";
import { checkSharedRuntimeSemantics } from "../hub-protocol-semantics.ts";
import { registerSchemas } from "../verify-hub-protocol.ts";
import { type Finding, ReplayError } from "./review-inventory.ts";

const SCHEMAS = resolve(
  import.meta.dir,
  "../../../design/hub-protocol/schemas",
);
const KIB = 1024;

/** Each frame's schema and byte limit. */
const FRAMES = {
  "world.read": ["host", "worldReadRequest", 64 * KIB],
  "world.snapshot": ["host", "worldReadReply", 1024 * KIB],
  "review.respond": ["worker", "reviewRespondOrder", 64 * KIB],
  "review.proposed": ["worker", "reviewProposedReply", 64 * KIB],
  "worker.refused": ["worker", "workerRefusedReply", 64 * KIB],
  snapshotFile: ["worker", "workerSnapshotFile", 1024 * KIB],
  replyArtifact: ["worker", "reviewReplyArtifactContent", 1024 * KIB],
} as const;

type FrameName = keyof typeof FRAMES;

interface Protocol {
  ajv: Ajv2020;
  ids: Map<string, string>;
  codes: ReadonlySet<string>;
}

let compiled: Protocol | undefined;

/** The registered schemas, compiled once for the whole process. */
function protocol(): Protocol {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  const failures: string[] = [];
  const registered = registerSchemas(SCHEMAS, ajv, failures);
  if (failures.length > 0) throw new ReplayError(failures.join("\n"));
  const defs = registered.schemaDocsByFile.get("common.schema.json")?.$defs;
  const errorCode = isRecord(defs) ? defs.errorCode : undefined;
  const codes = isRecord(errorCode) ? errorCode.enum : undefined;
  if (!Array.isArray(codes))
    throw new ReplayError("the protocol lists no codes");
  compiled = { ajv, ids: registered.schemaIdByFile, codes: new Set(codes) };
  return compiled;
}

/** The error codes of the protocol catalog. */
export const errorCodes = (): ReadonlySet<string> => protocol().codes;

/** How a frame breaks its schema, if it does. */
export function schemaIssues(name: FrameName, frame: unknown): string[] {
  const [file, definition] = FRAMES[name];
  const { ajv, ids } = protocol();
  const validate = ajv.getSchema(
    `${ids.get(`${file}.schema.json`)}#/$defs/${definition}`,
  );
  if (!validate) throw new ReplayError(`no schema for ${name}`);
  return validate(frame) ? [] : [`${name}: ${ajv.errorsText(validate.errors)}`];
}

/** Every way a frame breaks its schema, its byte limit or the shared rules. */
export function frameIssues(name: FrameName, frame: unknown): string[] {
  const schema = schemaIssues(name, frame);
  if (schema.length > 0) return schema;
  const limit = FRAMES[name][2];
  const bytes = Buffer.byteLength(`${JSON.stringify(frame)}\n`);
  return [
    ...(bytes > limit ? [`${name}: ${bytes} bytes exceed ${limit}`] : []),
    ...checkSharedRuntimeSemantics(frame).map(
      (v) => `${name}: ${v.rule}: ${v.message}`,
    ),
  ];
}

export const digestOf = (value: unknown): string =>
  `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;

const isThread = (f: Finding) => f.kind === "thread";

/** Findings as the two target lists of a page. */
export function targetLists(findings: readonly Finding[]) {
  return {
    threads: findings.filter(isThread).map((f) => ({
      threadId: f.source,
      threadRevision: f.revision,
      resolved: false,
    })),
    summaryFindings: findings
      .filter((f) => !isThread(f))
      .map((f) => ({
        sourceKind: f.kind,
        sourceId: f.source,
        sourceRevision: f.revision,
        findingId: f.finding,
        authorId: "reviewer-1",
        body: `Synthetic finding ${f.finding}.`,
      })),
  };
}

/** Findings as the two outcome lists of a proposal. */
export function outcomeLists(
  findings: readonly Finding[],
  disposition: string,
) {
  const summaryOutcomes = findings
    .filter((f) => !isThread(f))
    .map((f) => ({
      sourceKind: f.kind,
      sourceId: f.source,
      sourceRevision: f.revision,
      findingId: f.finding,
      disposition,
    }));
  return {
    threadOutcomes: findings.filter(isThread).map((f) => ({
      threadId: f.source,
      threadRevision: f.revision,
      disposition,
    })),
    ...(summaryOutcomes.length > 0 ? { summaryOutcomes } : {}),
  };
}

type Fields = Record<string, unknown>;
const records = (value: unknown): Fields[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

/** The findings a page or a proposal names, in its order. */
export function findingsIn(threads: unknown, summaries: unknown): Finding[] {
  return [
    ...records(threads).map(
      (t): Finding => ({
        kind: "thread",
        source: String(t.threadId),
        finding: "",
        revision: Number(t.threadRevision),
      }),
    ),
    ...records(summaries).map(
      (s): Finding => ({
        kind:
          s.sourceKind === "review-body" ? "review-body" : "summary-comment",
        source: String(s.sourceId),
        finding: String(s.findingId),
        revision: Number(s.sourceRevision),
      }),
    ),
  ];
}
