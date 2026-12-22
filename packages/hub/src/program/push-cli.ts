// Scope: one-command owner setup for Web Push (`push-init <configuration>`).
// Generates an ECDSA P-256 VAPID key pair beside `signingKeyFile` with mode
// 0600, outside SQLite and outside backups. Never prints private key material.
import { initVapidKeyFile } from "../push/vapid.ts";
import { readConfig } from "./config.ts";
import { checked, diagnostic, Refusal } from "./failure.ts";

export function runPushInit(args: readonly string[]): void {
  try {
    const [file] = args;
    if (!file || args.length !== 1) {
      throw new Refusal(
        "invalid-configuration",
        undefined,
        "expected push-init <configuration>",
      );
    }
    const config = checked("invalid-configuration", () =>
      readConfig(file, "provision"),
    );
    const result = checked("insecure-secret-file", () =>
      initVapidKeyFile(config.signingKeyFile),
    );
    console.log(
      JSON.stringify({
        vapid: {
          path: result.path,
          publicKey: result.publicKey,
          created: result.created,
        },
      }),
    );
  } catch (error) {
    console.error(diagnostic(error));
    process.exitCode = 1;
  }
}
