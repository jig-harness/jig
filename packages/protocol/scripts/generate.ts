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
import { formatted } from "./contract/format.ts";
import { contractOutputs } from "./contract/outputs.ts";
import { messagesOutput } from "./messages-output.ts";

const root = join(import.meta.dir, "..");
const dir = join(root, "generated");
const outputs: Record<string, string> = {
  "messages.ts": messagesOutput(root),
  ...Object.fromEntries(contractOutputs(DOCUMENTS, registry)),
};
// The package check lets a task read only the generated files listed here.
outputs["outputs.json"] = `${JSON.stringify(Object.keys(outputs))}\n`;
// One formatter process handles every file: each start costs far more than
// the formatting.
const formattedOutputs = await formatted(root, Object.entries(outputs));
mkdirSync(dir, { recursive: true });
for (const [name, text] of formattedOutputs) {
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
