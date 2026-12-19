import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnRooted } from "../../../lib/tree-root.ts";
import { listenerInspectionSupported, ownsListener } from "./listener.ts";

const trees: {
  end: (signal: NodeJS.Signals) => void;
  rootExited: () => Promise<boolean>;
  release: () => void;
}[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const tree of trees.splice(0)) {
    tree.end("SIGKILL");
    await tree.rootExited();
    tree.release();
  }
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const LISTENING = [
  "import { createServer } from 'node:net';",
  "import { writeFileSync } from 'node:fs';",
  "const server = createServer();",
  "server.listen(0, '127.0.0.1', () => {",
  "  const address = server.address();",
  "  writeFileSync(process.env.PORT_FILE, String(address.port));",
  "});",
  "setTimeout(() => {}, 60000);",
].join("\n");
const IDLE = "setTimeout(() => {}, 60000)";

function start(script: string, portFile?: string) {
  const tree = spawnRooted([process.execPath, "-e", script], {
    cwd: tmpdir(),
    ...(portFile === undefined
      ? {}
      : { env: { ...process.env, PORT_FILE: portFile } }),
    stdout: "pipe",
    stderr: "pipe",
    timeoutSec: 60,
  });
  trees.push(tree);
  return tree;
}

async function portFrom(file: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(file, "utf8").trim();
      if (/^\d+$/.test(text)) return Number(text);
    } catch {
      // The listener has not written its port yet.
    }
    await Bun.sleep(25);
  }
  throw new Error("the listener did not report its port");
}

describe.skipIf(!listenerInspectionSupported())(
  "the process that holds a listening port",
  () => {
    test("the tree that started the listener owns it, and another tree does not", async () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-listener-"));
      dirs.push(dir);
      const file = join(dir, "port");
      const listener = start(LISTENING, file);
      const port = await portFrom(file);
      const idle = start(IDLE);
      expect(ownsListener(listener.child.pid, port)).toBe(true);
      expect(ownsListener(idle.child.pid, port)).toBe(false);
    });

    test("another process's listener is not the child tree's while it starts", async () => {
      const server = createServer();
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      const port =
        typeof address === "object" && address !== null ? address.port : 0;
      try {
        const idle = start(IDLE);
        expect(port).toBeGreaterThan(0);
        expect(ownsListener(idle.child.pid, port)).toBe(false);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  },
);
