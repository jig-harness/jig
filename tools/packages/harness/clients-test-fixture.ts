// Scope: shared fake publisher, mock model server, and fake agent candidate
// builders used by client update lifecycle and hardening tests.
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { Defect } from "../../../plugin/shared/errors.ts";
import { startSuite, type Suite } from "./suite.ts";

export const sha256Hex = (bytes: Buffer | string): string =>
  createHash("sha256").update(bytes).digest("hex");

export const sha512Hex = (bytes: Buffer | string): string =>
  createHash("sha512").update(bytes).digest("hex");

export function tarGzOf(
  dir: string,
  entries: readonly string[],
  outFile: string,
): Buffer {
  const ran = Bun.spawnSync(["tar", "-czf", outFile, "-C", dir, ...entries], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(ran, 0, "creating tar.gz");
  return readFileSync(outFile);
}

export function makeFakeAgy(
  version: string,
  mode = "ok",
  stallFile?: string,
): string {
  return `#!/bin/sh
case "$1" in
  --version) echo "antigravity ${version}"; exit 0 ;;
  login) echo "Signed in"; exit 0 ;;
esac
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ "${mode}" = "bad-settings" ]; then
  echo "error: unknown value for agentMode" >&2
  exit 2
fi
if [ "${mode}" = "stall" ]; then
  ${stallFile ? `echo "CHECKING" > "${stallFile}"` : ""}
  sleep 30
  exit 0
fi
printf 'version=%s\\n' "${version}" > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"status":"SUCCESS","usage":{"input_tokens":10,"output_tokens":5}}'
exit 0
`;
}

export function makeFakeCodex(version: string): string {
  return `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli ${version}"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --add-dir) OUT="$2"; shift 2 ;;
    *) shift ;;
  esac
done
printf 'version=%s\\n' "${version}" > "$OUT/smoke.txt"
cat > "$OUT/jig-result.json" <<'EOF'
{
  "schema": "jig-worker-result/v1",
  "summary": "smoke review ok",
  "artifacts": [{ "artifactId": "smoke", "kind": "log-summary", "relativePath": "smoke.txt" }],
  "threadOutcomes": [],
  "summaryOutcomes": []
}
EOF
echo '{"type":"turn.completed","usage":{"input_tokens":15,"output_tokens":6}}'
exit 0
`;
}

export interface ClientTestFixture {
  readonly suite: Suite;
  readonly scratch: string;
  readonly agyProfile: string;
  readonly codexHome: string;
  readonly routes: Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => void
  >;
  readonly publisherUrl: string;
  readonly mockModelPort: number;
  publishAgy(version: string, mode?: string, stallFile?: string): Buffer;
  publishCodex(
    version: string,
    helperBody?: string,
  ): {
    readonly archive: Buffer;
    readonly codexBody: string;
    readonly helperBody: string;
  };
  stop(): void;
}

export async function startClientTestFixture(
  prefix: string,
): Promise<ClientTestFixture> {
  const suite = await startSuite({ managed: true });
  const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const agyProfile = join(scratch, "agy-profile");
  mkdirSync(join(agyProfile, ".gemini", "antigravity-cli"), {
    recursive: true,
    mode: 0o700,
  });
  chmodSync(agyProfile, 0o700);
  writeFileSync(
    join(agyProfile, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
    '{"token":"test-only"}\n',
    { mode: 0o600 },
  );

  const codexHome = join(scratch, "codex-home");
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const payload = Buffer.from(JSON.stringify({ exp: 4_102_444_800 })).toString(
    "base64url",
  );
  writeFileSync(
    join(codexHome, "auth.json"),
    JSON.stringify({
      tokens: { access_token: `hdr.${payload}.sig`, account_id: "acct-test" },
    }),
    { mode: 0o600 },
  );

  const routes = new Map<
    string,
    (req: IncomingMessage, res: ServerResponse) => void
  >();
  const publisher: Server = createServer((req, res) => {
    res.setHeader("connection", "close");
    const handler = routes.get(req.url ?? "");
    if (handler === undefined) {
      res.writeHead(404).end("not found");
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve) =>
    publisher.listen(0, "127.0.0.1", resolve),
  );
  const pubAddr = publisher.address();
  if (pubAddr === null || typeof pubAddr === "string")
    throw new Defect("expected TCP publisher server");
  const publisherUrl = `http://127.0.0.1:${pubAddr.port}`;

  const mockModel: Server = createServer((_req, res) => {
    res.setHeader("connection", "close");
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) =>
    mockModel.listen(0, "127.0.0.1", resolve),
  );
  const modelAddr = mockModel.address();
  if (modelAddr === null || typeof modelAddr === "string")
    throw new Defect("expected TCP mock model server");
  const mockModelPort = modelAddr.port;

  return {
    suite,
    scratch,
    agyProfile,
    codexHome,
    routes,
    publisherUrl,
    mockModelPort,
    publishAgy(version, mode = "ok", stallFile) {
      const dir = join(
        scratch,
        `pkg-agy-${version}-${mode}-${randomUUID().slice(0, 8)}`,
      );
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "antigravity"),
        makeFakeAgy(version, mode, stallFile),
        { mode: 0o755 },
      );
      const archive = tarGzOf(dir, ["antigravity"], join(dir, "cli.tar.gz"));
      routes.set("/manifests/linux_amd64.json", (_req, res) =>
        res.end(
          JSON.stringify({
            version,
            url: `${publisherUrl}/agy/${version}.tar.gz`,
            sha512: sha512Hex(archive),
          }),
        ),
      );
      routes.set(`/agy/${version}.tar.gz`, (_req, res) => res.end(archive));
      return archive;
    },
    publishCodex(version, helperBody = "#!/bin/sh\nexit 0\n") {
      const dir = join(
        scratch,
        `pkg-codex-${version}-${randomUUID().slice(0, 8)}`,
      );
      mkdirSync(join(dir, "bin"), { recursive: true });
      const codexBody = makeFakeCodex(version);
      writeFileSync(join(dir, "bin/codex"), codexBody, { mode: 0o755 });
      writeFileSync(join(dir, "bin", "codex-code-mode-host"), helperBody, {
        mode: 0o755,
      });
      writeFileSync(join(dir, "bin", "codex-exec-server"), helperBody, {
        mode: 0o755,
      });
      const archiveName = "codex-package-x86_64-unknown-linux-musl.tar.gz";
      const archive = tarGzOf(dir, ["bin"], join(dir, archiveName));
      const hash = sha256Hex(archive);
      const sums = `${hash}  ${archiveName}\n`;
      routes.set("/repos/openai/codex/releases/latest", (_req, res) =>
        res.end(
          JSON.stringify({
            tag_name: `rust-v${version}`,
            assets: [
              {
                name: archiveName,
                digest: `sha256:${hash}`,
                browser_download_url: `${publisherUrl}/codex/${archiveName}`,
              },
              {
                name: "codex-package_SHA256SUMS",
                digest: `sha256:${sha256Hex(sums)}`,
                browser_download_url: `${publisherUrl}/codex/sums`,
              },
            ],
          }),
        ),
      );
      routes.set(`/codex/${archiveName}`, (_req, res) => res.end(archive));
      routes.set("/codex/sums", (_req, res) => res.end(sums));
      return { archive, codexBody, helperBody };
    },
    stop() {
      publisher.close();
      mockModel.close();
      suite.stop();
      rmSync(scratch, { recursive: true, force: true });
    },
  };
}
