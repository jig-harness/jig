// Scope: the protocol package's generate step. It reads schema/messages.json
// and writes generated/messages.ts (the stand-in messages: one TypeScript type
// per message, the message names and the schema version), and generates the
// hosted hub contract from src/contract into generated/contract/ (see
// scripts/contract/outputs.ts). The files are derived and git-ignored; every
// consumer's typecheck and build needs them first. A write that would not
// change a file is skipped, so concurrent runs agree.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import { DOCUMENTS, registry } from "../src/contract/index.ts";
import { contractOutputs } from "./contract/outputs.ts";

interface Schema {
  version: number;
  messages: { name: string; fields: Record<string, "string" | "number"> }[];
}

/** The schema file is not in the shape the generator reads. */
class SchemaError extends Error {
  override name = "SchemaError";
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const FIELD_TYPES = new Set(["string", "number"]);
// Words TypeScript refuses as an interface name.
const RESERVED = new Set(
  `any as await bigint boolean break case catch class const continue debugger
  default delete do else enum export extends false finally for function if
  implements import in instanceof interface let never new null number object
  package private protected public return static string super switch symbol
  this throw true try typeof undefined unknown var void while with yield`.split(
    /\s+/,
  ),
);

/**
 * The first key an object in `text` lists twice. `JSON.parse` keeps only the
 * last, so the source is read; `text` must already have parsed as JSON.
 */
function duplicateKey(text: string): string | undefined {
  const objects: Set<string>[] = [];
  for (const [token, string, colon] of text.matchAll(
    /("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g,
  )) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (string !== undefined && colon !== undefined) {
      const key = String(JSON.parse(string));
      if (objects.at(-1)?.has(key)) return key;
      objects.at(-1)?.add(key);
    }
  }
  return undefined;
}

/** Why `schema/messages.json` is not a schema, or undefined when it is. */
const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fieldProblem(
  message: string,
  field: string,
  type: unknown,
): string | undefined {
  if (!IDENTIFIER.test(field))
    return `schema/messages.json is not a schema: message ${message} field ${JSON.stringify(field)} must be a TypeScript identifier`;
  if (typeof type !== "string" || !FIELD_TYPES.has(type))
    return `schema/messages.json is not a schema: message ${message} field ${field} must be "string" or "number"`;
  return undefined;
}

function fieldsProblem(
  message: string,
  fields: Record<string, unknown>,
): string | undefined {
  for (const [field, type] of Object.entries(fields)) {
    const problem = fieldProblem(message, field, type);
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function messageProblem(
  message: unknown,
  i: number,
  names: Set<string>,
): string | undefined {
  if (!isPlain(message))
    return `schema/messages.json is not a schema: message ${i} must be an object`;
  const name = message.name;
  if (typeof name !== "string" || !IDENTIFIER.test(name) || RESERVED.has(name))
    return `schema/messages.json is not a schema: message ${i} name must be a TypeScript identifier that is not a reserved word`;
  if (names.has(name))
    return `schema/messages.json is not a schema: message ${name} is listed twice`;
  names.add(name);
  return isPlain(message.fields)
    ? undefined
    : `schema/messages.json is not a schema: message ${name} fields must be an object`;
}

function schemaProblem(value: unknown): string | undefined {
  if (!isPlain(value))
    return "schema/messages.json is not a schema: not an object";
  if (typeof value.version !== "number" || !Number.isFinite(value.version))
    return "schema/messages.json is not a schema: version must be a finite number";
  if (!Array.isArray(value.messages))
    return "schema/messages.json is not a schema: messages must be a list";
  const names = new Set<string>();
  for (const [i, message] of value.messages.entries()) {
    const problem = messageProblem(message, i, names);
    if (problem !== undefined) return problem;
    const doc = message as { name: string; fields: Record<string, unknown> };
    const field = fieldsProblem(doc.name, doc.fields);
    if (field !== undefined) return field;
  }
  return undefined;
}

const root = join(import.meta.dir, "..");

/**
 * The formatter's executable, resolved from the installed dependency the way
 * the package's own imports are, so it does not depend on where the package
 * sits relative to the repository root.
 */
function biomeBin(): string {
  const manifest = Bun.resolveSync("@biomejs/biome/package.json", root);
  return join(dirname(manifest), "bin", "biome");
}

/**
 * The text as the repository's formatter writes it, so the format gate holds
 * the generated TypeScript and JSON to the same rules as the rest of the tree
 * without an exclusion. Other files are left as generated.
 */
async function formatted(name: string, text: string): Promise<string> {
  if (!/\.(ts|json)$/.test(name)) return text;
  const run = Bun.spawn(
    [
      process.execPath,
      biomeBin(),
      "format",
      `--stdin-file-path=packages/protocol/generated/${name}`,
    ],
    {
      cwd: root,
      stdin: Buffer.from(text),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (code !== 0)
    throw new SchemaError(
      `the formatter failed on generated/${name}: ${err.trim()}`,
    );
  return out;
}

/** The generated text, written the way the formatter writes it (short lists on one line). */
function render(schema: Schema): string {
  const names = schema.messages.map((m) => JSON.stringify(m.name));
  const lines = [
    "// Generated by packages/protocol/scripts/generate.ts from schema/messages.json.",
    "// Do not edit.",
    `export const PROTOCOL_VERSION = ${schema.version};`,
    `export const MESSAGE_KINDS = [${names.join(", ")}] as const;`,
  ];
  for (const { name, fields } of schema.messages)
    lines.push(
      "",
      `export interface ${name} {`,
      ...Object.entries(fields).map(([field, type]) => `  ${field}: ${type};`),
      "}",
    );
  return `${lines.join("\n")}\n`;
}

const source = readFileSync(join(root, "schema", "messages.json"), "utf8");
const parsed: unknown = JSON.parse(source);
const twice = duplicateKey(source);
const problem =
  twice === undefined
    ? schemaProblem(parsed)
    : `schema/messages.json is not a schema: ${JSON.stringify(twice)} is listed twice in one object`;
if (problem !== undefined) throw new SchemaError(problem);
const schema = parsed as Schema;
const dir = join(root, "generated");
const outputs: Record<string, string> = {
  "messages.ts": render(schema),
  ...Object.fromEntries(contractOutputs(DOCUMENTS, registry)),
};
// The package check lets a task read only the generated files listed here.
outputs["outputs.json"] = `${JSON.stringify(Object.keys(outputs))}\n`;
// One formatter process per file, run side by side: each start costs far more
// than the formatting.
await Promise.all(
  Object.entries(outputs).map(async ([name, text]) => {
    outputs[name] = await formatted(name, text);
  }),
);
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries(outputs)) {
  const out = join(dir, name);
  if (existsSync(out) && readFileSync(out, "utf8") === text) continue;
  mkdirSync(dirname(out), { recursive: true });
  // Written beside the file and renamed over it, so a reader never sees half.
  const partial = `${out}.${process.pid}.tmp`;
  writeFileSync(partial, text);
  renameSync(partial, out);
}
// Anything else here is left from an output that is no longer generated: a
// renamed file must not hide behind its predecessor. Another run's
// half-written `.tmp` file is not ours to remove.
function prune(at: string): void {
  for (const entry of readdirSync(at, { withFileTypes: true })) {
    const path = join(at, entry.name);
    const name = relative(dir, path).replaceAll("\\", "/");
    if (
      entry.isDirectory() &&
      Object.keys(outputs).some((o) => o.startsWith(`${name}/`))
    )
      prune(path);
    else if (!(name in outputs) && !entry.name.endsWith(".tmp"))
      rmSync(path, { recursive: true, force: true });
  }
}
prune(dir);
